FROM node:22-alpine

WORKDIR /app
RUN apk add --no-cache su-exec

COPY backend ./backend
COPY BriefReady_Contrast_Fix.html ./BriefReady_Contrast_Fix.html
COPY docker-entrypoint.sh /usr/local/bin/briefready-entrypoint

ENV NODE_ENV=production
ENV DATA_DIR=/var/lib/briefready

RUN chmod 755 /usr/local/bin/briefready-entrypoint && mkdir -p /var/lib/briefready && chown -R node:node /var/lib/briefready

VOLUME ["/var/lib/briefready"]
EXPOSE 10000
ENTRYPOINT ["/usr/local/bin/briefready-entrypoint"]
CMD ["node", "backend/server.mjs"]