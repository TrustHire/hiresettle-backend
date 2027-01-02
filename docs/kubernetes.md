# Kubernetes / Helm deployment

This document describes the reference Helm chart shipped in [`helm/hiresettle-backend`](../helm/hiresettle-backend/) for deploying the HireSettle NestJS API to Kubernetes.

> For the general production release flow (image build, migration ordering, required secrets), see [Deployment](./deployment.md). For secret rotation, see [Secrets](./secrets.md).

## Chart overview

- **Chart**: `helm/hiresettle-backend` (Chart.yaml: `name: hiresettle-backend`, `type: application`)
- **App**: NestJS API listening on port `3000` (configurable via `containerPort` / `config.PORT`)
- **Image**: `ghcr.io/trusthire/hiresettle-backend` by default (tag defaults to the chart `appVersion` when `image.tag` is empty)
- **Kubernetes**: `>=1.23.0-0`

The chart renders a Deployment, Service, ConfigMap, optional Secret, optional HPA, optional PodDisruptionBudget, and a ServiceAccount. Pods run as a non-root user with a read-only root filesystem and dropped Linux capabilities.

## Values reference

Override defaults with `-f values-<env>.yaml` and/or `--set`. The table below lists the main values (see [`values.yaml`](../helm/hiresettle-backend/values.yaml) for the full, authoritative list).

| Value | Default | Description |
| --- | --- | --- |
| `replicaCount` | `2` | Fixed replica count when `autoscaling.enabled` is `false`. |
| `image.repository` | `ghcr.io/trusthire/hiresettle-backend` | Container image repository. |
| `image.tag` | `""` | Image tag; defaults to chart `appVersion` when empty. |
| `image.pullPolicy` | `IfNotPresent` | Kubernetes image pull policy. |
| `imagePullSecrets` | `[]` | Pull secrets for a private registry. |
| `nameOverride` / `fullnameOverride` | `""` | Override chart/resource names. |
| `serviceAccount.create` | `true` | Create a ServiceAccount. |
| `serviceAccount.annotations` | `{}` | Annotations for the ServiceAccount (e.g. IRSA/workload identity). |
| `serviceAccount.name` | `""` | ServiceAccount name; generated from fullname when empty. |
| `podAnnotations` / `podLabels` | `{}` / `{}` | Extra pod metadata. |
| `podSecurityContext` | `runAsNonRoot: true`, `runAsUser: 1000`, `runAsGroup: 1000`, `fsGroup: 1000`, `seccompProfile: RuntimeDefault` | Pod-level security context. |
| `securityContext` | `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]` | Container security context. |
| `containerPort` | `3000` | Port the NestJS app listens on. |
| `service.type` | `ClusterIP` | Service type. |
| `service.port` | `80` | Service port (targets the container `http` port). |
| `service.annotations` | `{}` | Service annotations. |
| `config` | see values.yaml | Non-secret env vars rendered into a ConfigMap and loaded via `envFrom` (`NODE_ENV`, `PORT`, `API_PREFIX`, `LOG_LEVEL`, `STELLAR_NETWORK`, `ALLOWED_ORIGINS`, etc.). |
| `secrets.existingSecret` | `""` | Name of a pre-existing Secret containing sensitive env vars (recommended: External Secrets / Sealed Secrets / Vault). When set, the chart does **not** create a Secret. |
| `secrets.values` | `{}` | Key/value secret env vars (only used when `existingSecret` is empty). **Do not commit real values.** |
| `jwtSigningKeys.enabled` | `true` | Mount RS256 signing keys as a file and set `JWT_SIGNING_KEYS_FILE`. |
| `jwtSigningKeys.existingSecret` | `""` | Secret containing the signing-keys JSON. |
| `jwtSigningKeys.key` | `signing-keys.json` | Key inside the Secret holding the JSON array of signing keys. |
| `jwtSigningKeys.mountPath` | `/etc/hiresettle/jwt` | Mount path for the signing-keys file. |
| `extraEnv` | `[]` | Extra plain env vars (e.g. `JWT_ACTIVE_KID` during rotation). |
| `migrations.enabled` | `true` | Run `prisma migrate deploy` in an init container before the API starts. |
| `migrations.command` | `["npx", "prisma", "migrate", "deploy"]` | Migration command. |
| `resources` | requests `250m`/`256Mi`, limits `1`/`512Mi` | CPU/memory requests and limits for the API (and migration init container). |
| `probes.startup` | path `/healthz/live`, period 5s, timeout 3s, failureThreshold 30 | Startup probe (gives the app up to ~150s to boot). |
| `probes.liveness` | path `/healthz/live`, period 10s, timeout 3s, failureThreshold 3 | Liveness probe. |
| `probes.readiness` | path `/healthz/ready`, period 10s, timeout 5s, failureThreshold 3 | Readiness probe. |
| `autoscaling.enabled` | `true` | Create a HorizontalPodAutoscaler (disables fixed `replicaCount`). |
| `autoscaling.minReplicas` / `maxReplicas` | `2` / `10` | HPA replica bounds. |
| `autoscaling.targetCPUUtilizationPercentage` | `70` | CPU utilization target. |
| `autoscaling.targetMemoryUtilizationPercentage` | `80` | Memory utilization target. |
| `podDisruptionBudget.enabled` | `true` | Create a PodDisruptionBudget. |
| `podDisruptionBudget.minAvailable` | `1` | Minimum available pods during voluntary disruptions. |
| `terminationGracePeriodSeconds` | `30` | Pod termination grace period (the container also sleeps 5s on `preStop` to drain). |
| `nodeSelector` / `tolerations` / `affinity` | `{}` / `[]` / `{}` | Scheduling controls. |
| `topologySpreadConstraints.enabled` | `true` | Spread pods across nodes (`kubernetes.io/hostname`, `maxSkew: 1`, `ScheduleAnyway`). |

## Health endpoints and probes

The chart maps Kubernetes probes to the app's health endpoints (configured under `probes.*`):

| Probe | Default path | Purpose |
| --- | --- | --- |
| `startupProbe` | `GET /healthz/live` | Confirms the process is up during startup. Failure threshold `30` × `5s` allows slow boots (migrations/network) before liveness takes over. |
| `livenessProbe` | `GET /healthz/live` | Confirms the process is still alive. A failing liveness probe restarts the container. |
| `readinessProbe` | `GET /healthz/ready` | Confirms the instance is ready to receive traffic (dependencies healthy). A failing readiness probe removes the pod from Service endpoints without restarting it. |

All probes use HTTP GET against the container `http` port (`containerPort`, default `3000`). Adjust paths/timeouts with `probes.*` if you change the app's health routes or startup characteristics.

## Secrets

Sensitive values (database URL, JWT secrets, SMTP credentials, Stellar keys, etc.) are injected as environment variables via `envFrom`:

- **Recommended:** set `secrets.existingSecret` to the name of a Secret managed by your secret store (External Secrets Operator, Sealed Secrets, Vault Agent, etc.). The chart will reference it and will **not** create a Secret.
- **Chart-managed (non-production convenience):** leave `secrets.existingSecret` empty and provide `secrets.values`. The chart renders an Opaque Secret named `<release>-hiresettle-backend`. Do not commit real values to git.

Typical keys (see [`values.yaml`](../helm/hiresettle-backend/values.yaml) and [docs/secrets.md](./secrets.md)):

- `DATABASE_URL` (required by the app and migrations)
- `JWT_SECRET` (HS256 fallback / legacy; min 32 chars)
- `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`
- `REDIS_URL` (when using Redis-backed features)
- `SOROBAN_CONTRACT_ADDRESS` / Stellar keys as required by your deployment

Non-secret configuration goes in `config` (rendered into a ConfigMap). Pods are rolled when the ConfigMap or chart-managed Secret checksum changes.

### JWT signing keys (RS256)

When `jwtSigningKeys.enabled` is `true` (default), the chart mounts a signing-keys JSON file and sets `JWT_SIGNING_KEYS_FILE` to `<mountPath>/<key>` (default `/etc/hiresettle/jwt/signing-keys.json`). The Secret must contain a `signing-keys.json` entry with an array like:

```json
[
  { "kid": "2026-10", "privateKey": "<pem>", "publicKey": "<pem>" },
  { "kid": "2026-09", "publicKey": "<pem>" }
]
```

Use `extraEnv` to set `JWT_ACTIVE_KID` during rotation. See [JWT signing keys](./jwt-keys.md) for the full rotation procedure.

## Migrations

When `migrations.enabled` is `true` (default), the Deployment runs an init container named `migrate` before the API container starts:

```yaml
command: ["npx", "prisma", "migrate", "deploy"]
```

The init container uses the same image, env vars (`envFrom` ConfigMap + Secret), and security context as the app. Prisma's `migrate deploy` takes an advisory lock, so concurrent pods are safe during rolling updates; however, prefer letting one rollout drive the migration. The app container only starts after the migration init container succeeds.

To disable chart-managed migrations (for example, if you run migrations as a separate Job/release step), set:

```yaml
migrations:
  enabled: false
```

## Horizontal scaling

Horizontal scaling is controlled by the `autoscaling` values:

- `autoscaling.enabled: true` creates an `autoscaling/v2` HorizontalPodAutoscaler targeting the Deployment.
- The HPA scales between `minReplicas` and `maxReplicas` (defaults `2`–`10`) on CPU (70%) and memory (80%) average utilization.
- Scale-down uses a 300s stabilization window and caps reductions to 50% per 60s.
- When autoscaling is enabled, the Deployment's fixed `replicaCount` is not rendered; set `autoscaling.enabled: false` to use `replicaCount`.

For safe scale-out/rollouts, the chart also supports:

- `podDisruptionBudget` (default enabled, `minAvailable: 1`) to protect availability during voluntary disruptions.
- `topologySpreadConstraints` (default enabled) to spread pods across nodes.
- Rolling update strategy (`maxSurge: 25%`, `maxUnavailable: 0`) and a `preStop` sleep to drain in-flight requests before shutdown.

## Install examples

The commands below assume you run them from the repository root. Replace namespaces, hostnames, image tags, and secret references with your real values.

### Staging

```bash
helm upgrade --install hiresettle-api ./helm/hiresettle-backend \
  --namespace hiresettle-staging --create-namespace \
  -f helm/hiresettle-backend/values.yaml \
  --set image.tag=v0.1.0 \
  --set config.NODE_ENV=staging \
  --set config.STELLAR_NETWORK=testnet \
  --set config.ALLOWED_ORIGINS=https://staging.app.hiresettle.example \
  --set secrets.existingSecret=hiresettle-staging-api \
  --set autoscaling.minReplicas=2 \
  --set autoscaling.maxReplicas=5
```

### Production

```bash
helm upgrade --install hiresettle-api ./helm/hiresettle-backend \
  --namespace hiresettle-production --create-namespace \
  -f helm/hiresettle-backend/values.yaml \
  --set image.tag=v0.1.0 \
  --set config.NODE_ENV=production \
  --set config.STELLAR_NETWORK=mainnet \
  --set config.ALLOWED_ORIGINS=https://app.hiresettle.example \
  --set secrets.existingSecret=hiresettle-production-api \
  --set jwtSigningKeys.existingSecret=hiresettle-production-jwt-keys \
  --set autoscaling.minReplicas=2 \
  --set autoscaling.maxReplicas=10
```

For real environments, prefer a checked-in `values-staging.yaml` / `values-production.yaml` (without real secrets) instead of long `--set` chains:

```bash
helm upgrade --install hiresettle-api ./helm/hiresettle-backend \
  --namespace hiresettle-production --create-namespace \
  -f helm/hiresettle-backend/values.yaml \
  -f values-production.yaml
```

Before installing, make sure the referenced Secrets exist (or are provisioned by your secret manager) and that `DATABASE_URL` points at the target database. The migration init container will run `prisma migrate deploy` on startup.
