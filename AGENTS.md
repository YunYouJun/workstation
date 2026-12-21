# 项目清单

修改 `projects*.yaml` / `projects*.yml` 时，遵循 [项目清单规范](docs/guide/projects.md) 与 [校验协议](docs/guide/host-api.md#项目清单内容校验)，运行 `pnpm projects:schema:check` 并通过 `workstation host-json` 的 `validate-projects` 确认返回 `ok: true` 且 `result.valid: true`。
