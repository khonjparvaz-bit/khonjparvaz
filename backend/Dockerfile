FROM node:20-bookworm-slim
WORKDIR /app
COPY backend/package*.json ./backend/
RUN npm --prefix backend install --omit=dev
RUN cd backend && npx playwright install --with-deps chromium
COPY . .
ENV NODE_ENV=production
ENV STATIC_ROOT=/app
CMD ["node", "backend/src/server.js"]
