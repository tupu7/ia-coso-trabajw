'use strict';

const { loadConfig, loadSchema } = require('./config_loader');
const { buildAgentMessages } = require('./prompt_builder');
const { executeWithResilience } = require('./provider_client');

function buildChain(agentCfg) {
  return [agentCfg.primary, ...(agentCfg.fallback || [])];
}

function getAuditCompleteness(validCount) {
  if (validCount >= 3) return 'COMPLETE';
  if (validCount === 2) return 'PARTIAL';
  if (validCount === 1) return 'PROVISIONAL';
  return 'NONE';
}

/**
 * Executes or resumes an execution from its latest checkpointed stage.
 * Guarantees completed stages are never re-executed unnecessarily on recovery.
 */
async function runOrResumeExecution({ executionId, store, configOverrides = {}, testHooks = {} }) {
  const config = loadConfig(configOverrides);
  let state = await store.getExecution(executionId);
  if (!state) {
    throw new Error(`Execution ${executionId} does not exist`);
  }
  if (state.execution_status === 'completed') {
    return state;
  }

  state = await store.updateExecution(executionId, {
    execution_status: 'processing',
  });

  const providerUsed = { ...(state.provider_used || {}) };
  const errorLogs = [...(state.error_logs || [])];
  let totalRetries = state.retry_count || 0;

  try {
    // =========================================================================
    // STAGE 1: Prompt Engineer
    // =========================================================================
    if (!state.optimized_prompt) {
      await store.updateExecution(executionId, { current_stage: 'prompt_engineer' });
      const { systemPrompt, userPrompt } = buildAgentMessages('prompt_engineer', state);
      const res = await executeWithResilience({
        executionId,
        stage: 'prompt_engineer',
        providerChain: buildChain(config.agents.prompt_engineer),
        config,
        store,
        systemPrompt,
        userPrompt,
        schema: loadSchema('prompt_engineer.schema.json'),
        maxTokens: config.agents.prompt_engineer.max_tokens,
      });
      totalRetries += res.retriesUsed;
      if (!res.ok) {
        throw new Error(res.error);
      }
      providerUsed.prompt_engineer = `${res.provider}:${res.model}`;
      state = await store.updateExecution(executionId, {
        optimized_prompt: res.data,
        constraints: res.data.constraints || [],
        acceptance_criteria: res.data.acceptance_criteria || [],
        provider_used: providerUsed,
        retry_count: totalRetries,
      });
      if (testHooks.abortAfterStage === 'prompt_engineer') {
        await store.updateExecution(executionId, { execution_status: 'interrupted' });
        const err = new Error('Simulated crash after prompt_engineer');
        err.simulatedCrash = true;
        throw err;
      }
    }

    // =========================================================================
    // STAGE 2: Executor
    // =========================================================================
    if (!state.executor_output) {
      await store.updateExecution(executionId, { current_stage: 'executor' });
      const { systemPrompt, userPrompt } = buildAgentMessages('executor', state);
      const res = await executeWithResilience({
        executionId,
        stage: 'executor',
        providerChain: buildChain(config.agents.executor),
        config,
        store,
        systemPrompt,
        userPrompt,
        schema: loadSchema('executor.schema.json'),
        maxTokens: config.agents.executor.max_tokens,
      });
      totalRetries += res.retriesUsed;
      if (!res.ok) {
        throw new Error(res.error);
      }
      providerUsed.executor = `${res.provider}:${res.model}`;
      state = await store.updateExecution(executionId, {
        executor_output: res.data,
        provider_used: providerUsed,
        retry_count: totalRetries,
      });
      if (testHooks.abortAfterStage === 'executor') {
        await store.updateExecution(executionId, { execution_status: 'interrupted' });
        const err = new Error('Simulated crash after executor');
        err.simulatedCrash = true;
        throw err;
      }
    }

    // =========================================================================
    // STAGE 3: Refiner (preserves Executor solution if all refiner providers fail)
    // =========================================================================
    if (!state.refined_solution) {
      await store.updateExecution(executionId, { current_stage: 'refiner' });
      const { systemPrompt, userPrompt } = buildAgentMessages('refiner', state);
      const res = await executeWithResilience({
        executionId,
        stage: 'refiner',
        providerChain: buildChain(config.agents.refiner),
        config,
        store,
        systemPrompt,
        userPrompt,
        schema: loadSchema('refiner.schema.json'),
        maxTokens: config.agents.refiner.max_tokens,
      });
      totalRetries += res.retriesUsed;
      if (res.ok) {
        providerUsed.refiner = `${res.provider}:${res.model}`;
        state = await store.updateExecution(executionId, {
          refined_solution: res.data,
          refinement_skipped: false,
          provider_used: providerUsed,
          retry_count: totalRetries,
        });
      } else {
        // Explicit fallback policy from Section 3.2.D: never discard Executor output
        errorLogs.push({ stage: 'refiner', message: res.error, timestamp: new Date().toISOString() });
        providerUsed.refiner = 'skipped:executor_preserved';
        state = await store.updateExecution(executionId, {
          refined_solution: {
            refined_solution: state.executor_output.solution,
            changes_made: [],
            errors_corrected: [],
            unresolved_issues: ['Refinement skipped because all refiner providers failed.'],
            verification_required: ['Manual review recommended because refiner failed.'],
            acceptance_criteria_status: [],
          },
          refinement_skipped: true,
          provider_used: providerUsed,
          error_logs: errorLogs,
          retry_count: totalRetries,
        });
      }
      if (testHooks.abortAfterStage === 'refiner') {
        await store.updateExecution(executionId, { execution_status: 'interrupted' });
        const err = new Error('Simulated crash after refiner');
        err.simulatedCrash = true;
        throw err;
      }
    }

    // =========================================================================
    // STAGE 4: Parallel Council Evaluators (independent branches, fault-tolerant)
    // =========================================================================
    await store.updateExecution(executionId, { current_stage: 'council' });
    const existingRuns = await store.getEvaluatorRuns(executionId);
    const existingSuccessRoles = new Set(
      existingRuns.filter((r) => r.status === 'success').map((r) => r.evaluator_role)
    );

    const evaluatorDefs = [
      config.agents.council_technical,
      config.agents.council_adversarial,
      config.agents.council_completeness,
    ];
    const evalSchema = loadSchema('council_evaluator.schema.json');

    await Promise.all(
      evaluatorDefs.map(async (evalCfg) => {
        if (existingSuccessRoles.has(evalCfg.role)) {
          return;
        }
        const { systemPrompt, userPrompt } = buildAgentMessages('council_evaluator', state, {
          evaluator_role: evalCfg.role,
        });
        const res = await executeWithResilience({
          executionId,
          stage: `council_${evalCfg.role.toLowerCase()}`,
          providerChain: buildChain(evalCfg),
          config,
          store,
          systemPrompt,
          userPrompt,
          schema: evalSchema,
          maxTokens: evalCfg.max_tokens,
        });
        totalRetries += res.retriesUsed;

        if (res.ok) {
          providerUsed[`council_${evalCfg.role.toLowerCase()}`] = `${res.provider}:${res.model}`;
          await store.saveEvaluatorRun({
            execution_id: executionId,
            evaluator_role: evalCfg.role,
            provider: res.provider,
            model: res.model,
            status: 'success',
            overall_score: res.data.overall_score,
            verdict: res.data.verdict,
            parsed_json: res.data,
            error_message: null,
            latency_ms: res.latencyMs,
          });
        } else {
          providerUsed[`council_${evalCfg.role.toLowerCase()}`] = 'failed';
          errorLogs.push({
            stage: `council_${evalCfg.role.toLowerCase()}`,
            message: res.error,
            timestamp: new Date().toISOString(),
          });
          await store.saveEvaluatorRun({
            execution_id: executionId,
            evaluator_role: evalCfg.role,
            provider: evalCfg.primary,
            model: config.providers[evalCfg.primary]?.model || 'unknown',
            status: 'failed',
            overall_score: null,
            verdict: null,
            parsed_json: null,
            error_message: res.error,
            latency_ms: null,
          });
        }
      })
    );

    const allEvaluatorRuns = await store.getEvaluatorRuns(executionId);
    const validEvaluations = allEvaluatorRuns
      .filter((r) => r.status === 'success' && r.parsed_json)
      .map((r) => r.parsed_json);
    const auditCompleteness = getAuditCompleteness(validEvaluations.length);

    state = await store.updateExecution(executionId, {
      evaluator_results: allEvaluatorRuns,
      audit_completeness: auditCompleteness,
      provider_used: providerUsed,
      error_logs: errorLogs,
      retry_count: totalRetries,
    });

    if (testHooks.abortAfterStage === 'council') {
      await store.updateExecution(executionId, { execution_status: 'interrupted' });
      const err = new Error('Simulated crash after council');
      err.simulatedCrash = true;
      throw err;
    }

    // =========================================================================
    // STAGE 5: Final Judge (enforces audit-completeness & critical-error policies)
    // =========================================================================
    await store.updateExecution(executionId, { current_stage: 'final_judge' });

    if (validEvaluations.length === 0) {
      // Policy: 0 evaluations -> stop audit phase, never approve
      const haltedResult = {
        final_verdict: 'INSUFFICIENT_EVIDENCE',
        final_score: 0,
        audit_completeness: 'NONE',
        executive_summary: 'Audit halted: zero Council evaluations succeeded.',
        confirmed_errors: [],
        disputed_findings: [],
        unresolved_issues: ['No Council evaluator returned a valid evaluation.'],
        requirements_compliance: [],
        final_solution: state.refined_solution?.refined_solution || state.executor_output?.solution || '',
        recommended_actions: ['Inspect provider health and retry execution recovery.'],
        reasoning_summary: 'Policy requires at least 2 evaluations for conditional approval or 3 for full approval.',
      };
      return await store.updateExecution(executionId, {
        final_verdict: 'INSUFFICIENT_EVIDENCE',
        final_result: haltedResult,
        audit_completeness: 'NONE',
        execution_status: 'completed',
        current_stage: 'completed',
      });
    }

    const { systemPrompt, userPrompt } = buildAgentMessages('final_judge', state, {
      evaluations: validEvaluations,
      audit_completeness: auditCompleteness,
    });

    const judgeRes = await executeWithResilience({
      executionId,
      stage: 'final_judge',
      providerChain: buildChain(config.agents.final_judge),
      config,
      store,
      systemPrompt,
      userPrompt,
      schema: loadSchema('final_judge.schema.json'),
      maxTokens: config.agents.final_judge.max_tokens,
    });
    totalRetries += judgeRes.retriesUsed;

    if (!judgeRes.ok) {
      throw new Error(judgeRes.error);
    }

    providerUsed.final_judge = `${judgeRes.provider}:${judgeRes.model}`;
    const judgeOutput = structuredClone(judgeRes.data);

    // Deterministic policy guardrails on top of Judge output:
    // 1. Force accurate audit_completeness label
    judgeOutput.audit_completeness = auditCompleteness === 'PROVISIONAL' ? 'PARTIAL' : auditCompleteness;
    // 2. If only 1 evaluation -> provisional, CANNOT be APPROVED
    if (validEvaluations.length === 1 && judgeOutput.final_verdict === 'APPROVED') {
      judgeOutput.final_verdict = 'INSUFFICIENT_EVIDENCE';
      judgeOutput.recommended_actions.push('Only 1/3 Council evaluations available; full approval blocked by policy.');
    }
    // 3. If 2 evaluations -> cannot be unconditionally APPROVED; downgrade to APPROVED_WITH_RESERVATIONS
    if (validEvaluations.length === 2 && judgeOutput.final_verdict === 'APPROVED') {
      judgeOutput.final_verdict = 'APPROVED_WITH_RESERVATIONS';
      judgeOutput.recommended_actions.push('Partial audit (2/3 evaluators); third evaluator failed.');
    }
    // 4. If critical errors remain confirmed/unresolved -> force REJECTED
    const hasCritical = validEvaluations.some((e) => (e.critical_errors || []).length > 0);
    if (hasCritical && (judgeOutput.confirmed_errors || []).length > 0 && judgeOutput.final_verdict !== 'REJECTED') {
      judgeOutput.final_verdict = 'REJECTED';
    }

    return await store.updateExecution(executionId, {
      final_verdict: judgeOutput.final_verdict,
      final_result: {
        ...judgeOutput,
        audit_policy_status: auditCompleteness,
        refinement_skipped: state.refinement_skipped,
        evaluations_received: validEvaluations.length,
      },
      audit_completeness: auditCompleteness,
      provider_used: providerUsed,
      retry_count: totalRetries,
      execution_status: 'completed',
      current_stage: 'completed',
    });
  } catch (err) {
    if (!err.simulatedCrash) {
      errorLogs.push({ stage: state.current_stage, message: err.message, timestamp: new Date().toISOString() });
      await store.appendEvent({
        execution_id: executionId,
        stage: state.current_stage,
        event_type: 'execution_failed',
        message: err.message,
      });
      await store.updateExecution(executionId, {
        execution_status: 'failed',
        current_stage: 'failed',
        error_logs: errorLogs,
        retry_count: totalRetries,
      });
    }
    throw err;
  }
}

module.exports = {
  runOrResumeExecution,
  getAuditCompleteness,
};
