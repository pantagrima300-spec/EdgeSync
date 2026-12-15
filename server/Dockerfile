# EdgeSync relay. Build context: ./server
#   docker build -t edgesync-relay ./server        (podman build works the same)
# The binary is static and the schema migrations are embedded in it, so the runtime image needs nothing else.
# No secret is read or stored at build time; configuration arrives as EDGESYNC_* environment variables.
ARG GO_VERSION=1.27
FROM docker.io/library/golang:${GO_VERSION}-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/relay ./cmd/relay

FROM docker.io/library/alpine:3.22
# A fixed non-root user: the relay needs no privileges and writes nothing to disk.
RUN addgroup -S -g 10001 edgesync && adduser -S -u 10001 -G edgesync -H -s /sbin/nologin edgesync
COPY --from=build /out/relay /usr/local/bin/relay
USER 10001:10001
# Inside a container the relay must listen on all interfaces; it then REQUIRES authentication when it has a
# database (see docs/auth.md). Publish the port on 127.0.0.1 only unless a TLS proxy sits in front.
ENV EDGESYNC_ADDR=0.0.0.0:8080
EXPOSE 8080
# busybox wget is in the base image; /healthz answers 200 when the relay is serving.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["relay"]
