# Quality gate coverage

This page maps the maintained repository gates to their ownership. The root `package.json` is the canonical execution graph; update this page whenever a gate is added, removed, or renamed.

## Fast and full validation

```bash
bun run check       # fast CI gate
bun run check:full  # full repository validation
```

The merge workflow runs the fast gate with a five-minute job limit. It checks formatting, lint, selected repository gates, the workspace build and types, and targeted runtime tests. The full command adds the complete built test suites and the remaining maintained gates. See the [script index](../scripts/README.md) for entry points by purpose.

## Domain gates

| Domain | Gate | Responsibility |
| --- | --- | --- |
| Kernel | `check:kernel-schemas` | Wire-schema compatibility snapshots |
| Kernel | `check:kernel-arch` | Dependency direction and package contract |
| Core | `check:core-semantic-vocabulary` | Keeps product-domain vocabulary out of the shared core |
| Agent | `check:agent-schemas` | Tool and protocol schema stability |
| Agent | `check:agent-arch` | Agent package dependency boundaries |
| Agent | `check:agent-public-api` | Published entrypoints, declaration snapshots, and compatibility alias policy |
| Agent | `check:agent-browser` | Browser-facing Agent contracts |
| Agent | `check:conversation-semantics` | Conversation state semantics |
| Capabilities | `check:capabilities-arch` | Capability unit contracts, host boundaries, and retired package ownership |
| Features | `check:feature-contract` | Rebuilds the browser ESM and standalone declarations from the public v2 entry and verifies the baseline or a consumer's copied files |
| Ownership | `check:module-ownership` | Unified contract/types/impl/utils for every registered module; product API registration and documented injection contracts; class APIs beside implementations; data-only types and portable boundaries; registered implementation layers and tuning; operation-definition locations and generated surfaces; interface-controlled exports; registered environment variables and bounded lazy imports; browser-safe value chains; package entry mapping, module cards and executable invariant registries. See [module ownership](architecture/module-ownership.md). |
| Model | `check:model-arch` | Model package boundaries and publication metadata |
| Project | `check:project-arch` | Package shape and host/capability boundaries |

## Repository-wide gates

| Gate | Responsibility |
| --- | --- |
| `check:docs` | Verifies registered design sections, generated navigation, local links, and diff impact when given a base |
| `check:format` | Checks repository Biome formatting |
| `lint` | Runs the Biome correctness checks listed in `biome.json` |
| `check:package-pack-boundary` / `check:package-pack-safety` | Enforces isolated temporary pack directories and verifies safe packing |
| `check:host-contract-consumer` | Verifies consumers of the published host contracts |
| `check:release-source` | Validates local release identity, archive boundaries and Desktop and ADE snapshot generation, shared revision, product markers, file digests and drift detection |
| `check:readme-examples` | Checks module README examples against actual public TypeScript contracts |
| `check:lockfile-consistency` | Keeps workspace declarations and lockfile metadata aligned |
| `check:error-construction` | Enforces Core-owned runtime errors |
| `check:dependency-licenses` | Verifies the dependency license policy |
| `check:script` / `check:act-catalog` | Verifies generated model declarations, templates and Act documentation |
| `check:package-catalog` | Verifies the generated package inventory |
| `check:code-style` | Requires zero errors from the selected arch-guard checks in `arch-guard.config.mjs` |
| `check:dependency-security` | Runs patched-dependency probes and the documented dependency audit policy |
| `check:devtools-performance-engine` | Rebuilds and byte-compares the pinned third-party performance bundle |
| `check:public-readiness` | Verifies public metadata, licenses, links, secret patterns, and local-path hygiene |
| `check:platform-generation` | Ensures all packages declare the same Platform generation |

For runner and platform limitations, see [testing and platform support](engineering/testing.md).

## Baselines

The Agent and Kernel architecture checks fail on every violation. The maintained Agent snapshot records reviewed public declarations and their package version. The maintained Kernel snapshot records reviewed wire schemas and their protocol version. Both compatibility checks require an explicit update after review.

`check:code-style` requires zero violations of its selected arch-guard rules. These cover silent catches, raw timers, console use, and the repository’s comment language.

Biome’s experimental `noFloatingPromises` check can miss calls whose types it cannot infer, including `readFile` from `node:fs/promises` in the migration probe. Promise handling for such calls needs code review and runtime tests.

## Pull request expectation

Pull requests should report the exact commands run and separate failures introduced by the change from known repository baselines. A partial domain check must be described as partial validation.
