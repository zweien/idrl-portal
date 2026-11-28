# VPS 部署说明

本文档说明如何通过 GitHub Actions 将 idrl-portal 部署到自有 VPS，运行方式为 `Node.js + pnpm + PM2 + Nginx`。

## 部署架构

- GitHub 作为代码源（public repo，VPS 直接 `git fetch` 拉取）
- GitHub Actions 负责触发部署（Release / 手动 tag）
- VPS 上使用 `pm2` 托管 `next start`，应用名 `idrl-portal`
- `nginx` 反向代理 `portal.idrl.top` → `127.0.0.1:3050`
- SQLite 数据库存放在 VPS 本地磁盘（`prisma/db.sqlite`），不随部署重置
- 同一台 VPS 上还运行着 scheduling（端口 3018），部署脚本**禁止 `pm2 kill`**

## 前置条件

- Ubuntu 或 Debian 系统
- Node.js 24 + `corepack enable`（pnpm 版本由 package.json 的 `packageManager` 字段锁定为 11.12.0）
- 已安装 `git`、`pm2`、`nginx`、`certbot`、`build-essential`（better-sqlite3 原生编译需要）、`sqlite3`（授予首位管理员时用）

> 本仓库是公开的：下面每个端口、路径和用户名外部都能看到，所以不要依赖任何「别人不知道」的假设。
> 基础设施的真实地址（VPS IP、密钥）只放在 GitHub Secrets 里，不写进本文档。

## 第一次初始化 VPS

```bash
# 1. 系统依赖
apt-get update
apt-get install -y git curl build-essential python3 nginx certbot python3-certbot-nginx sqlite3

# 2. Node 24（独立安装到 /opt/node24，不动系统 Node —— 系统 Node 20
#    正在被 scheduling 使用，升级会导致它的 better-sqlite3 ABI 失配）
NODE_VER=$(curl -fsSL https://nodejs.org/dist/index.json | python3 -c "import json,sys; d=json.load(sys.stdin); print([v['version'] for v in d if v['version'].startswith('v24')][0])")
curl -fsSLO "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz"
mkdir -p /opt/node24
tar -xJf "node-${NODE_VER}-linux-x64.tar.xz" -C /opt/node24 --strip-components=1
rm "node-${NODE_VER}-linux-x64.tar.xz"
/opt/node24/bin/corepack enable --install-directory /opt/node24/bin
export PATH=/opt/node24/bin:$PATH

# 3. 专用运行用户。门户直接面向公网：以 root 运行时，应用里任何一个漏洞
#    都等于整台机器（连同 scheduling）失守，而部署本身并不需要 root。
adduser --system --group --home /home/idrl --shell /bin/bash idrl

# 4. pm2 开机自启。pm2 守护进程按用户隔离：idrl 有自己的一份，与 root
#    现有的（跑着 scheduling）互不影响。按输出提示以 root 执行那条命令。
runuser -l idrl -c 'pm2 startup'

# 5. 拉代码，目录归 idrl 所有
git clone https://github.com/zweien/idrl-portal.git /opt/idrl-portal
chown -R idrl:idrl /opt/idrl-portal
runuser -u idrl -- mkdir -p /opt/idrl-portal/logs
```

### 生产环境变量

编辑 `/opt/idrl-portal/.env.production`（只允许 idrl 读取：`chown idrl:idrl` + `chmod 600`）：

```env
NODE_ENV=production
PORT=3050
DATABASE_URL="file:prisma/db.sqlite"
SESSION_SECRET="replace-with-openssl-rand-base64-32"

# 钉钉 OAuth + 组织同步（从本地开发 .env 复制真实值）
DINGTALK_CLIENT_ID=""
DINGTALK_CLIENT_SECRET=""
DINGTALK_DEPT_ID="340351089"
DINGTALK_TRIP_PROCESS_CODE=""
DINGTALK_BUKAO_PROCESS_CODE=""

# Authentik SSO（如启用）
AUTHENTIK_ISSUER=""
AUTHENTIK_CLIENT_ID=""
AUTHENTIK_CLIENT_SECRET=""
```

说明：

- `PORT` 是应用监听端口，固定 `3050`
- `SESSION_SECRET` 生产必填，用 `openssl rand -base64 32` 生成；不要与本地开发用的相同（轮换它会让所有登录立即失效，必要时这也是一个应急手段）
- `.env.production` 只存在于 VPS，**不要提交到仓库**

## 配置 GitHub Actions Secrets

在仓库 `Settings -> Secrets and variables -> Actions` 中添加：

| Secret | 值 |
|---|---|
| `VPS_HOST` | VPS 的公网 IP（不要写进任何会提交的文件） |
| `VPS_USER` | `idrl`（上面的专用运行用户，不是 root） |
| `VPS_SSH_KEY` | 部署私钥全文（见下） |
| `VPS_APP_DIR` | `/opt/idrl-portal` |
| `VPS_PORT` | `22` |

## 配置部署 SSH Key

本地生成专用部署密钥（不要复用个人密钥）：

```bash
ssh-keygen -t ed25519 -C "github-actions-idrl-portal" -f ~/.ssh/github-actions-idrl-portal
```

将公钥追加到 VPS 上 idrl 用户的 `/home/idrl/.ssh/authorized_keys`（目录权限 700、文件 600，均归 idrl 所有），
私钥全文写入 GitHub Secret `VPS_SSH_KEY`。

> 部署密钥只用于登录 `idrl` 这个用户。确认部署正常后，在 `sshd_config` 中关闭密码登录
> （`PasswordAuthentication no`）并重启 sshd；建议再用 `ufw` 只放行 22 / 80 / 443。

### 已在 root 下运行的服务器：迁移到 idrl

一次性操作，应用会中断十几秒（只动本应用，**不要 `pm2 kill`）：

```bash
# 1. 以 root 停掉本应用，并从 root 的 pm2 列表里移除
pm2 stop idrl-portal && pm2 delete idrl-portal && pm2 save

# 2. 建用户、登记自启、接管目录（数据库、备份、上传都在目录里，一并改归属）
adduser --system --group --home /home/idrl --shell /bin/bash idrl
runuser -l idrl -c 'pm2 startup'      # 按提示以 root 执行输出的命令
chown -R idrl:idrl /opt/idrl-portal

# 3. 以 idrl 启动
runuser -l idrl
cd /opt/idrl-portal
export PATH=/opt/node24/bin:$PATH
export VPS_APP_DIR=/opt/idrl-portal
pm2 start ecosystem.config.js --env production --update-env
pm2 save
```

然后把 Secret `VPS_USER` 改成 `idrl`、部署公钥放进 idrl 的 `authorized_keys`，
手动跑一次 `Deploy to VPS` 验证；成功后再从 root 的 `authorized_keys` 里删掉部署公钥。

## Nginx 配置

`/etc/nginx/sites-available/idrl-portal`：

```nginx
server {
    listen 80;
    server_name portal.idrl.top;
    # 不在响应里暴露 nginx 版本号（应用侧的 X-Powered-By 已在 next.config.mjs 关闭）
    server_tokens off;

    location / {
        proxy_pass http://127.0.0.1:3050;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        # 显式覆盖 X-Forwarded-Host：nginx 默认透传客户端头，不覆盖的话
        # 客户端可伪造该头污染 getRequestOrigin（开放重定向）
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

启用并签发 HTTPS（前提：`portal.idrl.top` 的 DNS 已解析到本机）：

```bash
ln -s /etc/nginx/sites-available/idrl-portal /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot --nginx -d portal.idrl.top
```

### 登录入口限流

应用自身只对 API key 限流；下面两个入口不需要登录，而且每次请求都会让服务器去调用外部服务
（钉钉免登换码接口 / Authentik）。限流放在 nginx 这一层。`limit_req_zone` 只能写在 `http` 级别，
所以单独放一个文件：

```nginx
# /etc/nginx/conf.d/idrl-portal-limits.conf
# 每个公网 IP 平均 2 秒 1 次，允许突发 30 次。阈值取得比较宽：整个实验室
# 通常走同一个出口 IP，早高峰集中打开钉钉工作台也必须能过。
limit_req_zone $binary_remote_addr zone=idrl_login:10m rate=30r/m;
```

然后在**每一个** `server { … }` 块里（certbot 会生成 80 和 443 两个，都要加）、`location /` 之前加：

```nginx
    # 钉钉端内免登：每次请求都会调用一次钉钉接口
    location = /api/auth/dingtalk/exchange-authcode {
        limit_req zone=idrl_login burst=30 nodelay;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:3050;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Authentik 登录入口
    location = /api/auth/login/authentik {
        limit_req zone=idrl_login burst=30 nodelay;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:3050;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
```

改完 `nginx -t && systemctl reload nginx`。`/api/auth/me` 等其余接口**不要**放进限流，
它们每次页面加载都会被调用。

## 首次启动应用

应用始终以 `idrl` 身份运行：

```bash
runuser -l idrl        # 切到专用用户，下面的命令都在这个 shell 里执行
cd /opt/idrl-portal
export PATH=/opt/node24/bin:$PATH
corepack pnpm install --frozen-lockfile
corepack pnpm run build
DATABASE_URL="$(grep '^DATABASE_URL=' .env.production | cut -d= -f2- | tr -d '"')" \
  corepack pnpm exec prisma migrate deploy
export VPS_APP_DIR=/opt/idrl-portal
pm2 start ecosystem.config.js --env production --update-env
pm2 save
```

说明：

- `next build` / `next start` 会自动加载 `.env.production`（Next.js 内建行为），不需要手动 `source`
- `prisma migrate deploy` 是独立进程，只需 `DATABASE_URL`，用 grep/cut 提取而不是 `source` 整个文件（避免值里的 `$` 被 shell 展开）
- `VPS_APP_DIR` 需要导出给 pm2，否则 `ecosystem.config.js` 里的 `appDir` 会回退到默认值

查看状态（以 `idrl` 身份）：

```bash
pm2 status
pm2 logs idrl-portal
curl -I http://127.0.0.1:3050
```

## 授予首位管理员

通过 SSO 登录只会创建 `member` 账号，没有任何接口能把人提升为管理员（提权只能在服务器上完成）。
首位管理员这样产生：

1. 自己先用钉钉登录一次门户（此时是普通成员）。
2. 在 VPS 上查看账号。**务必以 `idrl` 身份执行**：用 root 去写 WAL 模式的数据库，
   可能让应用失去对 `db.sqlite-wal` / `-shm` 的写权限。

   ```bash
   runuser -u idrl -- sqlite3 /opt/idrl-portal/prisma/db.sqlite \
     "SELECT id, provider, externalId, role FROM User;"
   ```

3. 把自己的 `id` 提升为管理员，然后重新登录（角色每次请求都从数据库读取，无需重启）：

   ```bash
   runuser -u idrl -- sqlite3 /opt/idrl-portal/prisma/db.sqlite \
     "UPDATE User SET role='admin' WHERE id='<你的用户 id>';"
   ```

之后的其他管理员都在「管理后台 → 用户管理」里授予，不需要再进服务器。

## GitHub Actions 自动部署流程

workflow 不是由 `master` push 触发，而是由以下两种方式触发：

1. 发布 GitHub Release
2. 在 Actions 页面手动运行 `Deploy to VPS` 并指定 `tag`

自动部署时，workflow 会：

1. 通过 SSH 登录 VPS
2. `git fetch --all --tags` 并 `git checkout "tags/<release-tag>" -B release-deploy`
3. `pnpm install --frozen-lockfile`
4. `next build`（自动加载 `.env.production`）
5. `prisma migrate deploy`（对线上 SQLite 应用迁移）
6. `pm2 startOrReload ecosystem.config.js --env production --update-env`
7. `pm2 save`

线上部署版本严格对应指定 tag，不自动跟随 `master`。

> 注意：VPS 上同时运行 scheduling，部署脚本使用 `pm2 startOrReload`
> 而非 `pm2 kill`，避免误杀其他应用。

## 钉钉开发者后台配置

生产环境使用钉钉登录前，需在钉钉开放平台（开发者后台 → 应用开发 →
企业内部应用）完成以下配置。详细流程与官方文档链接见
[docs/research/2026-10-16-dingtalk-client-free-login.md](../research/2026-10-16-dingtalk-client-free-login.md)。

**扫码登录（浏览器）：**

- 「开发配置 > 安全设置 > 重定向URL」加入 `https://portal.idrl.top/api/auth/callback/dingtalk`，
  否则 OAuth 回调会被拒绝。
- 权限管理开通「通讯录个人信息读权限」（Contact.User.Read）。

**端内免登（钉钉客户端工作台打开）：**

- 应用信息 > 网页应用「应用首页地址」配为 `https://portal.idrl.top/?corpid=$CORPID$`
  （`$CORPID$` 由钉钉在工作台打开时自动替换；首页、回调、端内免登地址三者必须同域）。
- 「开发配置 > 安全设置」确认端内免登地址与服务器出口 IP。
- 权限管理确认基本权限 `qyapi_base`（免登码换 userid/unionid 的
  `topapi/v2/user/getuserinfo` 接口使用）。
- 服务端环境变量加 `NEXT_PUBLIC_DINGTALK_CLIENT_ID`（值同 `DINGTALK_CLIENT_ID`，
  公开值可进前端，供免登 JSAPI 传 clientId）。
- 改动后在「应用发布 > 版本管理与发布」发布新版本，**必须勾选「工作台应用」**，
  否则应用会被默认下线。

## 回滚

优先回滚到上一个稳定 tag：在 GitHub Actions 页面手动运行
`Deploy to VPS`，填入旧 tag 即可。

也可以在 VPS 上手动执行：

```bash
cd /opt/idrl-portal
git fetch --all --tags
git checkout "tags/v0.1.0" -B release-deploy
export PATH=/opt/node24/bin:$PATH
corepack pnpm install --frozen-lockfile
corepack pnpm run build
DATABASE_URL="$(grep '^DATABASE_URL=' .env.production | cut -d= -f2- | tr -d '"')" \
  corepack pnpm exec prisma migrate deploy
export VPS_APP_DIR=/opt/idrl-portal
pm2 startOrReload ecosystem.config.js --env production --update-env
pm2 save
```

> 回滚旧代码前注意数据库迁移方向：`prisma migrate deploy` 只向前应用迁移，
> 不会回退 schema。跨迁移回滚代码时确认旧代码能兼容当前 schema。

## 常见问题

### 应用无法启动

优先检查：

- `.env.production` 是否存在、`SESSION_SECRET` 是否配置
- `pm2 logs idrl-portal` 是否有端口占用或构建错误
- `curl -I http://127.0.0.1:3050` 是否通

### better-sqlite3 报 `ERR_DLOPEN_FAILED`

原生模块与当前 Node.js ABI 不匹配，常见于 VPS 升级过 Node.js。修复：

```bash
cd /opt/idrl-portal
rm -rf node_modules
export PATH=/opt/node24/bin:$PATH
corepack pnpm install --frozen-lockfile
corepack pnpm run build
export VPS_APP_DIR=/opt/idrl-portal
pm2 startOrReload ecosystem.config.js --env production --update-env
pm2 save
```

### GitHub Actions 无法 SSH

优先检查：

- `VPS_SSH_KEY` 是否为完整私钥（含 `-----BEGIN/END-----` 行）
- 公钥是否已写入 VPS 的 `authorized_keys`
- `VPS_USER`、`VPS_HOST`、`VPS_PORT` 是否正确

### 数据未持久化

SQLite 使用本地文件存储，请确保：

- `prisma/` 目录在 VPS 上可写（`prisma/db.sqlite` 已在 .gitignore 中，部署不会覆盖）
- 备份策略覆盖 `prisma/db.sqlite`

### 异地备份（强烈建议）

应用内置备份存在 `prisma/backups/`，与 `db.sqlite` 在**同一块盘**上——盘故障会同时丢失数据库和所有备份。`scripts/offsite-backup.sh` 用 rsync 把 `prisma/backups/` 增量同步到另一个位置（远程主机、外挂卷、或 rclone/S3 挂载点）：

```bash
# cron 每小时同步（在应用每日备份任务之后）
0 * * * * BACKUP_OFFSITE_TARGET=user@host:/srv/idrl-backups /opt/idrl-portal/scripts/offsite-backup.sh >> /var/log/idrl-offsite.log 2>&1
```

`BACKUP_OFFSITE_TARGET` 可指向任意 rsync 接受的目标。rsync 增量传输，重跑只传新快照；`--delete` 保持镜像与本地一致（本地裁剪掉的旧备份也会从远端删除）。

### 部署后健康检查

`deploy-vps.yml` 在 `pm2 startOrReload` 后轮询 `/api/health`（最多 10 次 × 2s）。返回非 2xx 则 workflow 标红退出，提醒人工介入——避免「SSH 退出 0 但应用已 wedged」的假成功。`ecosystem.config.js` 配置了 `healthcheck_url`，pm2 也会独立轮询并在连续失败时重启进程。
