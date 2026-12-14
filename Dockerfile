FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --production

COPY src/ ./src/
COPY frontend/ ./frontend/
COPY config/ ./config/
COPY prompts/ ./prompts/
COPY schemas/ ./schemas/
COPY db/ ./db/

ENV PORT=8080
ENV INTERNAL_PORT=8081

EXPOSE 8080 8081

CMD ["node", "frontend/server.js"]
