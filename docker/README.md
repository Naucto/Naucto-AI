# Chromium in Docker

The service runs as the unprivileged `node` user. Chromium creates its sandbox using Linux user
namespaces. Compose loads the [Playwright seccomp profile](https://github.com/microsoft/playwright/blob/v1.56.1/utils/docker/seccomp_profile.json)
unchanged. It allows `clone`, `setns` and `unshare` for this container. Review this profile before
deploying to a shared host. See [Playwright's Docker instructions](https://playwright.dev/docs/docker).

For a manual launch, run the following from the repository root with the usual service settings.

```sh
docker run --init --security-opt "seccomp=$PWD/docker/chromium-seccomp.json" -p 127.0.0.1:3100:3100 naucto-ai
```

If the host disallows unprivileged user namespaces, standard headless runs still work.
The profile comes from Microsoft Playwright, distributed under Apache 2.0. See
[LICENSE.playwright](LICENSE.playwright) and [NOTICE.playwright](NOTICE.playwright).
