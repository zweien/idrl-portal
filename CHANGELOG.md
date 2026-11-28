# 更新日志

本项目的所有重要变更都会记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [v0.11.23] - 2026-11-28

### 新增

- feat(auth): 会话可吊销——cookie 记录签发时间，登出或管理员「下线」后该账号所有已签发 cookie 立即失效；生产环境 cookie 名加 __Host- 前缀防同主域子域植入；/api/auth/me 改走统一鉴权（实时角色/封禁/吊销）

### 修复

- fix(api): 三个 multipart 入口按 Content-Length 前置拒绝超大请求体（413）；上传文件缓存改 private；Markdown 链接强制 rel=noopener noreferrer；Authentik discovery 进程内缓存 10 分钟；关闭 X-Powered-By
- fix(security): 备份上传限额 100MB 并存为正式备份纳入保留策略；恢复时回放授权状态（含会话吊销时间）并保留审计日志，中和备份里来源不明的 API key 与管理员账号
- fix(security): CSRF 仅放行 same-origin/none——SameSite=Lax cookie 会随同主域跨源请求携带，放行 same-site 等于让任一兄弟子域可借访客会话伪造 POST
- fix(deps): next 16.2.6 → 16.4.6（修复 5 个 critical RCE 公告）、xlsx 0.18.5 → 0.20.3（SheetJS 官方源，修复原型污染/ReDoS）；layout 移除自部署无用的 Vercel Analytics

### 其他

- docs: 部署文档移除真实 IP/root、新增专用运行用户迁移步骤、nginx 登录入口限流、首位管理员授予流程；README/API 参考同步安全行为变化；移除无实现的 INTRANET_CIDRS
- chore(ci): 部署 tag 加 ^v\d+\.\d+\.\d+$ 正则校验（防注入远程脚本）；全部 actions 固定到 commit SHA
- chore(test): 测试套件强制隔离——DATABASE_URL/BACKUPS_DIR/UPLOADS_DIR 默认指向临时目录，套件不再读写开发库与真实备份（此前 scheduler 测试每次运行都会读真实库并写入 prisma/backups）

## [v0.11.22] - 2026-11-16

### 新增

- feat(auth): 登录页按服务端配置渲染——Authentik 未配置时只显示钉钉登录 (#123)

### 其他

- docs(readme): 同步节假日/补卡/工时口径上线后的滞后内容——测试徽章、off 状态枚举、CSV 部门列、水位线 3 天补漏窗口与补拉提示、tripWorkHours 口径、目录与文档链接

## [v0.11.21] - 2026-11-10

### 新增

- feat(attendance): 节假日感知——休息日一等状态 off (#122)

## [v0.11.20] - 2026-11-08

### 新增

- feat(attendance): 出差日有真实打卡时按打卡跨度计工时（请假已是此逻辑） (#121)

## [v0.11.19] - 2026-11-08

### 新增

- feat(attendance): 同步补卡审批——通过的补卡自动修正该日考勤 (#120)

## [v0.11.18] - 2026-11-06

### 修复

- fix(personnel): constrain floor-plan overflow — mobile layout collapse root cause
- fix(personnel): drop stray closing div left from the Sheet-to-Dialog swap

## [v0.11.17] - 2026-11-06

### 修复

- fix(ui): 清理控制台噪音——移除自部署无意义的 Vercel Analytics + 抽屉无障碍标题 (#119)

### 其他

- ci(deploy): purge .next before build — damaged incremental cache poisoned a deploy (#118)

## [v0.11.16] - 2026-11-06

### 修复

- fix(personnel): replace vaul drawer with Radix Sheet for mobile details (#117)

## [v0.11.15] - 2026-11-06

### 修复

- fix(personnel): 16px search inputs to stop iOS focus auto-zoom (#116)

## [v0.11.14] - 2026-11-06

### 新增

- feat(personnel): 移动端点击工位——底部抽屉显示人员信息 (#115)

## [v0.11.12] - 2026-10-21

### 新增

- feat(attendance): 出差审批同行人同步标记 trip 状态 (#114)

## [v0.11.11] - 2026-10-18

### 新增

- feat(dashboard): 概览统计卡片可点击跳转对应页面 (#113)

## [v0.11.10] - 2026-10-18

### 修复

- fix(ui): use vh instead of dvh for modal height (old WebView support) (#112)

## [v0.11.9] - 2026-10-16

### 修复

- fix(ui): dialog centering via transform for old WebViews (DingTalk mobile) (#111)

## [v0.11.8] - 2026-10-16

### 修复

- fix(ui): replace color-mix alpha tints with rgb(var()) for old WebViews (#110)

## [v0.11.7] - 2026-10-16

### 新增

- feat(auth): dingtalk workbench in-client free-login

## [v0.11.6] - 2026-10-16

### 新增

- feat(ui): sticky page headers on all pages; avatar lightbox on personnel (#109)

## [v0.11.5] - 2026-10-16

### 新增

- feat(personnel): photo upload, shown on the personnel page (#108)

## [v0.11.4] - 2026-10-16

### 修复

- fix(admin): integration status read runtime env; explain reorder restrictions (#107)

## [v0.11.3] - 2026-10-16

### 新增

- feat(attendance): expose person department across attendance APIs (#106)

## [v0.11.2] - 2026-10-15

### 修复

- fix(dashboard): constrain news modal height and scroll the body (#104)

## [v0.11.1] - 2026-10-15

### 新增

- feat(personnel): add department field, filled from DingTalk member sync (#103)

### 其他

- chore: ignore managed-agents/ working artifacts

## [v0.11.0] - 2026-10-13

### 新增

- feat(brand): adopt IDRL visual identity (VI v0.1) across the portal (#102)

### 修复

- fix(test): best-effort temp dir cleanup so the suite passes on Windows

## [v0.10.3] - 2026-10-12

### 新增

- feat(admin): personnel-tab search filter + live seat mirroring (#101)

### 修复

- fix(attendance): 缺勤占位打卡不再写入 checkIn (#100)

## [v0.10.2] - 2026-10-11

### 修复

- fix(attendance): 缺勤占位打卡不再写入 checkIn (#100)

## [v0.10.1] - 2026-10-10

### 其他

- docs(readme): 完整更新至 v0.10.0 功能集 (#99)

## [v0.10.0] - 2026-10-10

### 新增

- feat(admin): 信息管理人员列表——邮箱列换为座位编号 (#98)

## [v0.9.2] - 2026-10-10

### 修复

- fix(admin): 编辑人员取消后无法再编辑的对话框死锁 (#96)

### 其他

- docs(skill): personnel 按职位筛选配方 + search 匹配范围与分页上限勘误 (#95)

## [v0.9.1] - 2026-10-10

### 修复

- fix(sync): 成员同步时考勤按钮误旋转 + 进度面板撑乱按钮行 (#94)

## [v0.9.0] - 2026-10-10

### 新增

- feat(admin): 信息管理页人员列表同步停用状态（徽章 + 恢复登录） (#93)

## [v0.8.0] - 2026-10-10

### 新增

- feat(personnel): 成员退出组织检测 + 一键停用 (#92)

## [v0.7.1] - 2026-10-09

### 修复

- fix(sync): auto-rename Person when DingTalk re-issues the userid (#91)

## [v0.7.0] - 2026-10-09

### 新增

- feat(sync): 钉钉同步后台任务化 + 实时进度反馈 + API 调用瘦身 (#90)

## [v0.6.2] - 2026-10-09

### 修复

- fix(personnel): 人员超过 100 人后，列表与搜索丢失第 101 位之后的人员（搜索不到「许超」） (#89)
- fix(floor-layout): 工位冲突报错显示具体人名与工位位置 (#88)

## [v0.6.1] - 2026-09-29

### 修复

- fix(security): 修复 run-1 审计确认的两项发现（备份恢复复活凭据 / cron 语法分歧静默杀任务） (#87)

## [v0.6.0] - 2026-08-21

### 新增

- feat(attendance): parse 京内因公 approval forms for trip status (#86)

### 其他

- docs(agent): bundle idrl-portal-api skill into repo and document in README

## [v0.5.1] - 2026-08-20

### 修复

- fix(floor-layout): 工位编辑器 zone id 冲突——10 层添加区域报 duplicate zone id: zone-100 (#85)

## [v0.5.0] - 2026-08-20

### 新增

- feat(attendance): show last sync time on personnel & attendance pages

### 修复

- fix(sync-time): codex review — local clock tick + separate backfill job name

## [v0.4.2] - 2026-08-06

### 修复

- fix(attendance): parse 京外 trip dates with 上午/下午 half-day format
- fix(attendance): fall back to own person for admin self-service records query

## [v0.4.1] - 2026-08-06

### 修复

- fix(deploy): stop app before prisma migrate to avoid SQLite lock

## [v0.4.0] - 2026-08-06

### 新增

- feat(feedback): discussion board for collecting user issues

### 修复

- fix(feedback): codex review — double-pagination, load-more, lastReplyAt recompute
- fix(csp): allow unsafe-eval in dev; gate HSTS to production

## [v0.3.0] - 2026-08-06

### 新增

- feat(ux,a11y): Radix Dialog for news modal, delete confirmations, Toaster
- feat(ops): pm2 healthcheck, deploy smoke test, off-site backup script
- feat(observability): /api/health, SyncLog retention, login audit
- feat(security): crypto-random upload names + bounded pagination
- feat(security): safe error responses + zod input validation
- feat(security): CSRF origin guard on mutations + sanitize news HTML
- feat(security): add HTTP security response headers + CSP
- feat(db): wrap multi-write operations in transactions
- feat(scheduler): per-job overlap guard + boot catch-up
- feat(db): enable WAL journal mode for concurrent read/write

### 优化

- perf(db,ui): hot-column indexes + lazy-load markdown in detail dialogs

### 其他

- Merge #80: CI migration dry-run (resolve .gitignore + session.test.ts comment conflicts)
- Merge branch 'phase5-ux-a11y'
- Merge branch 'phase4-perf'
- Merge branch 'phase3b-ops'
- Merge #76: observability (resolve scheduler.ts runAndLog+pruneSyncLogs overlap with #70)
- Merge #75: upload crypto-random + bounded pagination (resolve news route import conflict)
- Merge #74: validation + safeError (resolve additive CSRF+safeError import conflicts)
- Merge branch 'phase2b-csrf-sanitize'
- Merge branch 'phase2a-security-headers'
- Merge branch 'phase1c-write-transactions'
- Merge branch 'phase1b-scheduler-hardening'
- ci: migration dry-run step in CI (+ document test coverage/gaps)

## [v0.2.4] - 2026-08-05

### 修复

- fix(news): clearing the cover URL in the editor now persists (#68)

## [v0.2.3] - 2026-08-05

### 修复

- fix(sync-logs): 拍平考勤同步日志的 stats 嵌套 (#67)

## [v0.2.2] - 2026-08-05

### 新增

- feat(api): admin scope 支持 agent 门户管理（草稿审核/考勤查询/人员/日志） (#66)

## [v0.2.1] - 2026-08-04

### 新增

- feat(news): 编辑动态增加 Markdown 实时预览 (#65)

## [v0.2.0] - 2026-08-04

### 新增

- feat(news): 动态正文图片上传 (#64)

## [v0.1.9] - 2026-08-04

### 新增

- feat(attendance): 榜单前三名做成领奖台突出展示 (#62)

### 修复

- fix(ui): unify sidebar toggle, visible workstation status, denser personnel grid (#61)
- fix(floor-editor): use full zone name as workstation name prefix (#60)

## [v0.1.8] - 2026-07-30

### 修复

- fix(dingtalk): tolerate dt-<userid> id clash on member sync (#59)

## [v0.1.7] - 2026-07-23

### 其他

- chore: use IDRL logo for sidebar/header/login wordmarks (#58)
- chore: replace favicon with IDRL brand package (#57)

## [v0.1.6] - 2026-07-23

### 新增

- feat(admin): 动态/资源支持手动调整显示顺序 (#56)

## [v0.1.5] - 2026-07-22

### 新增

- feat(api): add resource:publish scope for key-based resource writes (#55)

## [v0.1.4] - 2026-07-22

### 新增

- feat(dashboard): 资源/动态页增加管理员编辑快捷入口 (#54)

### 其他

- docs(readme): 重写 README，补齐面向 agent 的完整 API 参考 (#53)

## [v0.1.3] - 2026-07-22

### 新增

- feat(admin): 工位布局支持调整区域显示顺序 (#52)

## [v0.1.2] - 2026-07-22

### 新增

- feat(release): 统一版本信息 + 更新日志页 + 固化发版脚本 (#51)

### 修复

- fix(release): execSync returns null with stdio inherit — guard .trim()
- fix(release): retry network git ops (fetch/push) on transient TLS failures

## [v0.1.1] - 2026-07-21

### 修复

- 登录跳转改用代理头（X-Forwarded-Proto/Host）推导公网源，修复扫码登录后被重定向到 `localhost:3050` 的问题（#50）
- nginx 配置显式覆盖 `X-Forwarded-Host`，防止客户端伪造该头（#50）

## [v0.1.0] - 2026-07-21

首个正式发布版本，部署至 https://portal.idrl.top 。

### 新增

- 工位平面图：楼层/区域/工位布局配置、人员分配、一人一座约束、可搜索下拉 + xlsx 导入
- 钉钉集成：成员同步、考勤/请假/出差状态同步、审批单解析（京内/京外）
- 考勤统计：打卡历史、今日最早打卡 Top 20、月度工时排行、个人/全员明细（#44）
- 考勤导出：逐日明细与工时汇总 CSV，自定义日期段，出差固定工时可配置（#45）
- 信息管理：分类、草稿/发布、API Key（独立限流）、操作审计日志
- 用户管理：角色设置、账号关联人员、禁用登录
- 钉钉/Authentik 双 SSO 登录

### 运维

- GitHub Actions 自动部署到 VPS：Release tag → SSH → pnpm 构建 → pm2（#46–#49）
