## 改动说明

- 解决的问题 / 新增的能力：
- 关联 Issue（如有）：

## 验收清单

- [ ] 在独立临时 `MAGPIE_CAPY_STATE_DIR` 下通过 `MAGPIE_CAPY_STORE=file` 与 `sqlite` 双后端 `node scripts/check.mjs .`
- [ ] 已为修复/新功能补充离线回归测试
- [ ] 已通过 `node scripts/privacy-scan.mjs`（0 处命中）
- [ ] 如涉及协议、状态机、环境变量或配置项变更，已同步 `README.md` / `README_EN.md` / `docs/internals.md`
- [ ] 未改动 `LICENSE` / `NOTICE.md` 归属声明，且不引入外部运行依赖
