# VelarOS Platform

[简体中文](README.zh-CN.md) · [Latest release](https://github.com/VelarOS-AI/VelarOS-Platform/releases/latest) · [Documentation](docs/readme.md)

This is the public source repository for VelarOS Platform, a TypeScript runtime and capability framework for building AI agents. The Runtime runs agent programs in Node.js, manages sessions and context, and routes capability calls through the Kernel’s permission checks. The host application supplies model access, storage, and execution policy.

## Install

GitHub Releases provides two installable archives:

| Package | Use it for |
| --- | --- |
| `@velaros-ai/velaros` | The Runtime, Kernel, model providers, script execution, sessions, and memory. |
| `@velaros-ai/capabilities` | Optional integrations for projects, browsers, desktop automation, documents, and other host capabilities. |

Open the [latest release](https://github.com/VelarOS-AI/VelarOS-Platform/releases/latest) and use the archive URLs in `release-manifest.json` as your dependency values. If you use Capabilities, pin both archives from the same release. The manifest records the source commit and checksums alongside the URLs. See the [installation contract](docs/architecture/unified-platform-release.md) for dependency resolution and upgrades.

## Get started

- [Runtime example](packages/velaros/act/runtime/README.md) shows how to create a Node.js runtime, open a session, submit input, and read events.
- [Script execution](packages/script/README.md) explains how agent programs call capabilities through the Kernel.
- [Architecture](docs/architecture/platform-runtime.md) traces a run from user input to model response and capability execution.
- [Source workspace catalog](docs/generated/package-catalog.json) lists the packages and public entry points maintained in this repository.

## Develop from source

Use [Bun 1.4.3](https://bun.sh/) and Node.js 24.22.0 or later.

```sh
git clone https://github.com/VelarOS-AI/VelarOS-Platform.git
cd VelarOS-Platform
bun install --frozen-lockfile
bun run build
bun run check
```

See the [script index](scripts/README.md) for repository commands and [testing and platform support](docs/engineering/testing.md) for the full checks and host requirements.

For cross-repository debugging, link both hosts (including nested workspace dependencies) to the same locally staged Platform and Capabilities packages. Do not put those links in release dependency declarations or lockfiles. Official publication uses the GitHub release workflow for an existing official tag; tag verification and release uploads use GitHub APIs. Local Git checks still verify that the build matches the tag and comes from a clean source tree. The release workflow does not push local commits or tags.

## License and security

VelarOS Platform is licensed under the [Apache License 2.0](LICENSE). See the [security policy](SECURITY.md) for private vulnerability reporting.
