FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --chmod=0644 package.json package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng && rm -rf /var/lib/apt/lists/*
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && install -d -m 0700 -o node -g node /var/lib/radar
COPY --chmod=0644 *.mjs ./
USER node
RUN for source in *.mjs; do node --check "$source" || exit 1; done
CMD ["node", "radar.mjs", "serve"]
