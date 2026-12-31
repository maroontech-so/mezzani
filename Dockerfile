FROM node:24-bookworm-slim

ENV NODE_ENV=production
ENV PORT=10000

RUN apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --include=dev --no-audit --no-fund
COPY . .
RUN npm run check && npm test && npm run build
RUN npm prune --omit=dev --no-audit --no-fund

EXPOSE 10000
CMD ["npm", "start"]
