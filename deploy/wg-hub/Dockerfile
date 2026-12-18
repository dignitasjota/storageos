# =============================================================================
# deploy/wg-hub/Dockerfile - Concentrador WireGuard del mantenimiento de gateways.
#
# Contexto de compilación: la raíz del repositorio (como las demás imágenes).
# Necesita NET_ADMIN, /dev/net/tun (por si el núcleo no tiene el módulo y tira de
# wireguard-go) y net.ipv4.ip_forward=1: lo pone docker-compose.portainer.yml.
# =============================================================================
FROM alpine:3.20

RUN apk add --no-cache nodejs iproute2 iptables wireguard-tools wireguard-go

WORKDIR /app
COPY deploy/wg-hub/rules.mjs deploy/wg-hub/server.mjs ./

ENV NODE_ENV=production
EXPOSE 51820/udp

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1

CMD ["node", "server.mjs"]
