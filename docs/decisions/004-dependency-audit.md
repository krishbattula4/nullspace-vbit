# ADR-004: Dependency Audit, Remediation, and Exact Pinning

- Status: accepted
- Date: 2026-12-15
- Task: P8.8

## Context

Nullspace ships a FastAPI backend (`backend/`) and a React + Vite + Vitest frontend (`frontend/`). Security audits run against the pre-hardening dependency manifests identified multiple high and critical advisories in JWT handling, ASGI request/static-file handling, test tooling, routing, and development bundling. Unpinned semver ranges (`^` and `~`) in `frontend/package.json` also risked pulling unvetted transitive updates outside `package-lock.json`.

### Tools and Versions Used
- `pip-audit` `2.10.1` (executed in a temporary external Python `3.13.1` virtual environment against `backend/requirements.txt` and `backend/requirements-dev.txt`)
- `npm audit` via `npm` `10.9.2` (`Node` `v22.14.0`) in `frontend/`

### Findings Before Upgrades

- **Backend (`pip-audit`) — 24 known findings across 4 packages** (including duplicate dependency-path rows):
  - `python-jose` `3.3.0`: `PYSEC-2024-232`, `PYSEC-2024-233`, `PYSEC-2025-185`, `PYSEC-2026-4298` (JWT bomb / algorithm & key handling bugs; unmaintained)
  - `ecdsa` `0.19.2` (transitive dependency of `python-jose`): `PYSEC-2026-1325` (Minerva timing side channel on P-256; upstream considers side-channel attacks out of scope with no fix planned)
  - `starlette` `0.41.3` (transitive dependency of `fastapi` `0.115.6`): `PYSEC-2026-161`, `PYSEC-2026-248`, `PYSEC-2026-249`, `PYSEC-2026-1941`, `PYSEC-2026-1942`, `PYSEC-2026-2280`, `PYSEC-2026-2281`
  - `pytest` `8.3.4` (`requirements-dev.txt`): `PYSEC-2026-1845`
- **Frontend (`npm audit`) — 16 vulnerabilities (11 moderate, 2 high, 3 critical)**:
  - `cross-spawn` `7.0.0 - 7.1.0` (critical): `GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`, `GHSA-w3gc-668g-rf8f`
  - `tinypool` `<=2.1.1` (critical): `GHSA-5gmw-xhrv-c9v3`, `GHSA-85c8-ppgw-ccpr`
  - `react-router` / `react-router-dom` `6.x` (high): `GHSA-wrjc-x8rr-h8h6`, `GHSA-337j-9hxr-rhxg`, `GHSA-7m2v-44vx-v55w`, `GHSA-x8j4-g9rr-8j87`
  - `vitest` `<=4.1.10` / `@vitest/mocker` `<=4.1.11` (moderate): `GHSA-82fw-gwwq-j7x9`, `GHSA-qxg6-89mg-rqv8`
  - `esbuild` `<=0.24.2` / `vite` `<=6.4.3` (moderate): `GHSA-67mh-4wv8-2f99`
  - `minimatch` / `typescript-eslint` (moderate): `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4`

### Findings After Upgrades

- **Backend (`pip-audit`)**: `No known vulnerabilities found` (0 findings).
- **Frontend (`npm audit`)**: `found 0 vulnerabilities` (0 findings: 0 moderate, 0 high, 0 critical).

## Decision

1. **Replace `python-jose` with `PyJWT==2.15.1` (`backend/requirements.txt`, `app/core/tokens.py`, `app/api/auth.py`, `tests/test_auth_tokens.py`)**:
   - Removed `python-jose[cryptography]==3.3.0` (and thus `ecdsa`).
   - Enforced `algorithms=["HS256"]` on every `jwt.decode` call, required `exp`, `sub`, and `jti` claims, and preserved identical `TokenExpired` / `TokenInvalid` mappings and idempotent `POST /auth/logout` behavior.
2. **Upgrade FastAPI, Starlette, and pytest**:
   - Upgraded `fastapi` `0.115.6` -> `0.168.1` and pinned `starlette==1.10.0`. Verified `uvicorn==0.32.1`, `websockets==14.1`, and `httpx==0.28.1` remain compatible across all unit tests and `scripts/integration_check.py`.
   - Upgraded `pytest` `8.3.4` -> `9.2.0` and `pytest-asyncio` `0.25.0` -> `1.5.0` in `backend/requirements-dev.txt`.
3. **Upgrade and pin frontend dependencies (`frontend/package.json`, `frontend/package-lock.json`, `frontend/.npmrc`)**:
   - Applied `npm audit fix` for `cross-spawn`, `minimatch`, and `typescript-eslint` (`8.76.0`).
   - Upgraded `react-router-dom` `^6.28.0` -> `7.18.7` (retaining `"react-router-dom"` imports and existing router APIs).
   - Upgraded `vitest` `^2.1.8` -> `4.1.12`, `vite` `^5.4.11` -> `7.3.8` (`esbuild` `0.28.2`), and `@vitejs/plugin-react` `^4.3.4` -> `5.2.0`.
   - Removed every `^` and `~` from `frontend/package.json`, added `frontend/.npmrc` with `save-exact=true`, and verified clean `npm ci` (matching `.github/workflows/ci.yml`).

## Alternatives considered

- **Upgrading `python-jose` to `3.4.0` / `3.5.0`**: Rejected because `PYSEC-2025-185` and `PYSEC-2026-4298` affect `3.5.0` as well, and `python-jose` pulls in `ecdsa` (`PYSEC-2026-1325`).
- **Upgrading to `vite@8.4.4` and `@vitejs/plugin-react@6.3.1`**: Attempted first, but `@vitejs/plugin-react@6.3.1` failed peer dependency resolution. Stepped to `vite@7.3.8` + `@vitejs/plugin-react@5.2.0`, which resolves all Vite/esbuild advisories and passes all tests and builds.
- **Upgrading to `vitest@5.1.2`**: Not selected because `vitest@4.1.12` resolves all `@vitest/mocker` and `tinypool` advisories without introducing Vitest 5 breaking engine requirements.

## Consequences & Accepted Risks

- **Accepted Supply-Chain Risk (`@privacyresearch/libsignal-protocol-typescript@0.0.16`)**: Last published in June 2025 and effectively unmaintained. It currently has zero `npm audit` advisories; we pin it at `0.0.16` (alongside `@privacyresearch/libsignal-protocol-protobuf-ts@0.0.9`), keep its full cryptographic and end-to-end test suite, and accept the risk for v1 because the protocol code is small and stable and replacing it is out of scope.
- **Non-security upstream deprecation notices**: `eslint@9.39.5` prints an EOL notice during `npm ci`, and `pytest` logs `StarletteDeprecationWarning` (`httpx` vs `httpx2` in `TestClient` and `HTTP_422_UNPROCESSABLE_ENTITY`) plus PyJWT's `InsecureKeyLengthWarning` for the 11-byte test secret `"test-secret"` in `conftest.py` (production enforces `>= 32` characters). None represent security advisories.
- **Submission gate**: Re-run `npm audit` and `pip-audit` before final submission to confirm no newly disclosed advisories affect pinned versions.
