# EdgeSync web app: Vite build, served as static files by an unprivileged nginx. Build context: ./client
# VITE_* values are compiled INTO the JavaScript every visitor downloads, so only PUBLIC values belong here
# (relay URL, Supabase URL, the anon key). Never pass the service_role key or a JWT secret.
ARG NODE_VERSION=24
FROM docker.io/library/node:${NODE_VERSION}-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG VITE_RELAY_URL=ws://localhost:8080/ws
ARG VITE_SUPABASE_URL=
ARG VITE_SUPABASE_ANON_KEY=
ARG VITE_OIDC_ISSUER=
ARG VITE_OIDC_CLIENT_ID=
ENV VITE_RELAY_URL=$VITE_RELAY_URL VITE_SUPABASE_URL=$VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY=$VITE_SUPABASE_ANON_KEY \
    VITE_OIDC_ISSUER=$VITE_OIDC_ISSUER VITE_OIDC_CLIENT_ID=$VITE_OIDC_CLIENT_ID
RUN npm run build

FROM docker.io/nginxinc/nginx-unprivileged:1.29-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
