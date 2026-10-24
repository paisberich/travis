# Deployment notes

## Wispbyte Node server

Set `TRYN_API_PORT` to the port assigned to the server in the Wispbyte panel. The backend uses `TRYN_API_PORT` first, then `PORT` if supplied by the runtime, and otherwise defaults to local-development port `4100`. The selected value must be a decimal integer from `1` to `65535`; startup fails clearly if it is invalid.

The HTTP listener binds to `0.0.0.0` so it can accept connections on the server's network interfaces. This bind address and configured port do not by themselves prove that Wispbyte exposes the port publicly or maps it to ingress.

After starting the server, check its startup output for the configured `0.0.0.0:<port>` address and verify the local health endpoint at `http://127.0.0.1:<port>/api/health`. Confirm Wispbyte's panel port mapping separately before treating the service as externally reachable. Keep the application in PAPER mode; LIVE trading remains rejected by configuration.
