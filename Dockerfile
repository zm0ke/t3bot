FROM node:22-slim

ENV NODE_ENV=production \
    T3BOT_HOST=0.0.0.0 \
    T3BOT_PORT=3890

WORKDIR /app

# Zero npm dependencies: only runtime sources and bundled example bots are needed.
COPY --chown=node:node package.json LICENSE ./
COPY --chown=node:node packages ./packages
COPY --chown=node:node examples/bots ./examples/bots

RUN mkdir -p /app/.data && chown -R node:node /app/.data

USER node
EXPOSE 3890

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3890/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/kernel/src/server.ts"]
