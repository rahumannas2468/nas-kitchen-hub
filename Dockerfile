FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=8080 KC_DATA_DIR=/data/kitchen
VOLUME ["/data"]
EXPOSE 8080
CMD ["node", "server.js"]
