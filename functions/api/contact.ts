/**
 * functions/api/contact.ts
 * ============================================================================
 * Cloudflare Pages Function：把网站联系表单代理转发给 n8n 的 webhook。
 *
 * 【这个文件唯一的存在理由】
 * n8n webhook 的 URL 一旦被浏览器 JS 直接调用，就会出现在页面源码 / network
 * 面板里，任何人都能拿着这个 URL 绕过前端直接刷 n8n。让浏览器只调用同源的
 * /api/contact，真正的 webhook 地址和共享密钥只存在于 Cloudflare 的服务端
 * 环境变量里，浏览器永远看不到。
 *
 * 部署路径：Cloudflare Pages 按文件系统路由 Functions，这个文件放在
 * functions/api/contact.ts 会自动映射到 POST /api/contact，不需要额外配置。
 *
 * ----------------------------------------------------------------------------
 * wrangler.toml 需要的绑定（KV 命名空间 + 密钥）：
 *
 *   [[kv_namespaces]]
 *   binding = "LEADS_KV"
 *   id = "<run: wrangler kv namespace create LEADS_KV, paste the id here>"
 *
 *   # N8N_WEBHOOK_URL / N8N_SHARED_SECRET 不要写进 wrangler.toml（那个文件通常
 *   # 会被提交进仓库）。用下面的命令把它们注册成加密的 Pages secret：
 *   #
 *   #   wrangler pages secret put N8N_WEBHOOK_URL
 *   #   wrangler pages secret put N8N_SHARED_SECRET
 *   #
 *   # 或者在 Cloudflare Dashboard -> Pages 项目 -> Settings -> Environment
 *   # variables 里以 "Encrypted" 类型添加，Production 和 Preview 分别设置。
 *
 * 部署后测试用的 curl（把 <your-domain> 换成实际域名，字段名需和上面的
 * ContactPayload 保持一致；company 是真实必填字段，website 是蜜罐必须留空）：
 *
 *   curl -i -X POST https://<your-domain>/api/contact \
 *     -H "Content-Type: application/json" \
 *     -d '{
 *           "name": "Test User",
 *           "email": "test@example.com",
 *           "company": "Example Sdn Bhd",
 *           "role": "Other",
 *           "message": "This is a QA test submission.",
 *           "website": "",
 *           "loadedAt": '"$(( $(date +%s%N) / 1000000 - 5000 ))"'
 *         }'
 *
 *   # loadedAt 故意减了 5000ms（5 秒前），让请求通过"提交太快=机器人"的时间戳
 *   # 校验；蜜罐字段 website 必须留空字符串才能通过校验。
 * ============================================================================
 */

// 这个文件假设项目里已经安装了 @cloudflare/workers-types（Cloudflare Pages /
// Workers 项目的标准做法，通常通过 `wrangler types` 生成，或者手动
// `npm install -D @cloudflare/workers-types` 并在 tsconfig.json 的 "types"
// 数组里加上它）。PagesFunction / KVNamespace 这些类型来自那个包的全局声明，
// 这里不重复 import，避免和项目实际的类型来源产生冲突。

/**
 * Env 描述了这个 Function 能访问的所有环境绑定。
 * N8N_WEBHOOK_URL 和 N8N_SHARED_SECRET 是 Pages 的加密 secret（见上方
 * wrangler.toml 注释块），LEADS_KV 是 KV 命名空间绑定。
 *
 * 硬性规则：这三个值不能被 console.log、不能被拼进任何返回给浏览器的
 * Response body、不能出现在任何错误信息里（包括抛出的 Error.message）。
 * 下面每一处用到它们的地方都会有对应的注释重申这一点，因为这是这个文件
 * 存在的核心安全前提，值得反复强调而不是只在顶部写一次就假设不会被忘记。
 */
interface Env {
  N8N_WEBHOOK_URL: string;
  N8N_SHARED_SECRET: string;
  LEADS_KV: KVNamespace;
}

/** 前端表单提交的原始 payload 形状。字段名需要和实际表单 name 属性对齐。 */
interface ContactPayload {
  name?: unknown;
  email?: unknown;
  /** 真实字段：访客的公司名（COPY.md 表单字段之一，必填）。 */
  company?: unknown;
  /** 真实字段：访客身份，必须是 ROLE_OPTIONS 之一。 */
  role?: unknown;
  message?: unknown;
  /** 蜜罐字段：真实用户看不到这个输入框（CSS 隐藏 + tabindex=-1），机器人脚本
   *  经常无差别填充所有 input，所以只要这个字段非空就判定为机器人提交。
   *  注意：蜜罐曾经叫 company，但 COPY.md 把 Company 定义为真实必填字段，
   *  两者冲突，故蜜罐改名为 website（机器人爱填、人类不可见的经典名字）。 */
  website?: unknown;
  /** 访客进入时所在的受众 tab（recruiting / b2b / coach），由前端 JS 从
   *  AudiencePaths 的 radio 状态读出并写入隐藏 input；无 JS 时缺失，允许。 */
  audienceContext?: unknown;
  /** 表单渲染完成时刻的时间戳（毫秒），由前端 JS 在页面加载时写入一个隐藏
   *  input。用来做"提交速度快到不可能是人"的行为校验。 */
  loadedAt?: unknown;
}

/** 校验通过后，喂给 n8n 和 KV fallback 的干净数据结构。 */
interface ValidatedLead {
  name: string;
  email: string;
  company: string;
  role: string;
  message: string;
  audienceContext: string | null;
  submittedAt: string;
  clientIp: string;
}

/** "I am a…" 下拉框的合法选项，与 COPY.md §5 Role select options 逐字一致。 */
const ROLE_OPTIONS = [
  'Recruiting agency',
  'B2B marketing agency',
  'High-ticket coach',
  'Other',
] as const;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' } as const;

const MIN_SUBMIT_DELAY_MS = 2000;
const N8N_TIMEOUT_MS = 8000;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 5;

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** 极简但够用的邮箱格式校验，不追求 RFC 5322 完整正确性，只拦低质量提交。 */
function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/**
 * 把未知形状的请求体校验并收窄成 ValidatedLead。
 * 任何一项不满足都返回 null，调用方统一返回同一种"提交无效"的 400 响应，
 * 不细分具体是哪个字段出错，避免把校验逻辑暴露给探测表单的攻击者。
 */
function validatePayload(raw: unknown, clientIp: string): ValidatedLead | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const payload = raw as ContactPayload;

  if (typeof payload.name !== 'string' || payload.name.trim().length === 0) return null;
  if (typeof payload.email !== 'string' || !isValidEmail(payload.email.trim())) return null;
  if (typeof payload.company !== 'string' || payload.company.trim().length === 0) return null;
  if (typeof payload.role !== 'string' || !(ROLE_OPTIONS as readonly string[]).includes(payload.role)) return null;
  if (typeof payload.message !== 'string' || payload.message.trim().length === 0) return null;

  // 蜜罐字段 website：存在时必须是空字符串。人类用户永远不会填它（CSS 让它在
  // 真实表单里不可见），机器人脚本通常会无差别填充表单里所有 input。
  if (payload.website !== undefined && typeof payload.website === 'string' && payload.website.length > 0) {
    return null;
  }

  // 时间戳校验：loadedAt 是"页面加载完成时刻"的毫秒时间戳，由前端 JS 写入
  // 隐藏 input。真人从页面出现到填完表单点提交，几乎不可能少于 2 秒。
  // - 存在：强制校验（JSON 为数字，表单编码为数字字符串，两者都接受）。
  // - 缺失：只可能来自无 JS 的原生表单提交（JS 路径的隐藏 input 一定存在）。
  //   原生提交是整页跳转，不可能被脚本低成本复用为"打开页面立刻 POST"，
  //   显式跳过这项校验，同时蜜罐和限流仍然生效。
  if (payload.loadedAt !== undefined && payload.loadedAt !== null && payload.loadedAt !== '') {
    const loadedAt = typeof payload.loadedAt === 'string'
      ? Number(payload.loadedAt)
      : payload.loadedAt;
    if (typeof loadedAt !== 'number' || !Number.isFinite(loadedAt)) return null;
    const elapsed = Date.now() - loadedAt;
    if (elapsed < MIN_SUBMIT_DELAY_MS) return null;
  }

  return {
    name: payload.name.trim().slice(0, 200),
    email: payload.email.trim().slice(0, 200),
    company: payload.company.trim().slice(0, 200),
    role: payload.role.slice(0, 50),
    message: payload.message.trim().slice(0, 5000),
    audienceContext:
      typeof payload.audienceContext === 'string' && payload.audienceContext.length > 0
        ? payload.audienceContext.slice(0, 30)
        : null,
    submittedAt: new Date().toISOString(),
    clientIp,
  };
}

/**
 * 基础的按 IP 边缘限流。用 KV 存一个"这个 IP 在当前窗口内提交过几次"的计数。
 *
 * 已知局限（写进注释而不是假装它是完美方案）：KV 是最终一致存储，没有原子
 * incr 操作，这里的 get-then-put 在并发请求下存在竞态窗口，理论上允许极少量
 * 超额请求通过。对于一个联系表单这种低频、非金融场景，这个精度足够；如果
 * 未来流量变大需要严格限流，应该换成 Durable Objects 或 Cloudflare 的
 * Rate Limiting 规则（在 dashboard 里配置，不占用 Worker 代码）。
 */
async function checkRateLimit(kv: KVNamespace, clientIp: string): Promise<boolean> {
  const key = `ratelimit:${clientIp}`;
  const current = await kv.get(key);
  const count = current ? parseInt(current, 10) : 0;

  if (count >= RATE_LIMIT_MAX_REQUESTS) {
    return false; // 超过窗口内允许的次数，拒绝。
  }

  await kv.put(key, String(count + 1), { expirationTtl: RATE_LIMIT_WINDOW_SECONDS });
  return true;
}

/**
 * 把校验通过的线索转发给 n8n。成功返回 true，任何失败（网络错误、超时、
 * 非 2xx 状态码）都返回 false，交给调用方走 KV fallback，不在这里抛异常。
 */
async function forwardToN8n(env: Env, lead: ValidatedLead): Promise<boolean> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), N8N_TIMEOUT_MS);

  try {
    const response = await fetch(env.N8N_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // 共享密钥放在自定义 header 里，n8n 端的 webhook 节点用它做一个
        // 简单的"这是我们自己网站发来的请求"校验，不是完整的签名验证，
        // 但足以挡掉直接扫到 webhook 路径的随机流量。
        'X-Webhook-Secret': env.N8N_SHARED_SECRET,
      },
      body: JSON.stringify(lead),
      signal: controller.signal,
    });

    return response.ok;
  } catch (err) {
    // 这里只记录"发生了错误"这一事实和错误的 message/name，绝不把
    // env.N8N_WEBHOOK_URL 或 env.N8N_SHARED_SECRET 写进日志。fetch 抛出的
    // 错误对象本身不包含这两个值，但仍然刻意只挑安全字段打日志，不做
    // console.error(err) 这种"把整个 error 对象吐出来"的偷懒写法，因为
    // 未来有人往 Env 或请求逻辑里加字段时，无差别打印整个对象很容易
        // 不小心把敏感值带进日志。
    const message = err instanceof Error ? err.message : 'unknown error';
    console.error('[contact] n8n forward failed:', message);
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * 落盘到 KV 的持久化兜底。
 *
 * 为什么这个 fallback 是强制的、不是"最好有"：n8n 实例过去是免费试用档位，
 * 空闲会休眠（第一次请求要等冷启动，期间容易超时），而且实例过去已经被
 * 清空过一次；2026-08-05 业主确认已升级付费档（见 STATE.md），休眠/到期
 * 风险降低，但"被清空"是行为风险、与套餐无关。如果联系表单唯一
 * 的落地路径是"POST 到一个可能在睡觉、可能被清空的服务"，任何一次 n8n
 * 故障都会让潜在客户的线索直接消失且没人知道。KV 兜底保证：不管 n8n 那边
 * 发生什么，提交的数据本身永远先被 Cloudflare 自己持久化一份。
 */
async function saveToKvFallback(kv: KVNamespace, lead: ValidatedLead): Promise<boolean> {
  try {
    // key 里带时间戳，保证天然按时间可排序、且几乎不可能撞 key；
    // 加一个短随机后缀进一步避免同一毫秒内并发提交互相覆盖。
    const suffix = crypto.randomUUID().slice(0, 8);
    const key = `lead:${lead.submittedAt}:${suffix}`;
    await kv.put(key, JSON.stringify(lead));
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    console.error('[contact] KV fallback write failed:', message);
    return false;
  }
}

/**
 * 真正处理 POST 请求的核心逻辑，被下面的 onRequest 分发调用。
 */
async function handlePost(context: { request: Request; env: Env }): Promise<Response> {
  const { request, env } = context;

  // Content-Type 校验：接受两种来源——
  // 1. 前端 JS fetch 发来的 application/json（增强路径）；
  // 2. 无 JS 时浏览器原生 <form method="POST"> 发来的表单编码（兜底路径，
  //    COPY.md 的 noscript 文案承诺"表单在无 JS 时也能用"，这条路径就是那个
  //    承诺成立的前提）。两类请求共用同一套校验/转发/兜底逻辑，只是解析方式
  //    和响应形式不同（表单编码成功/失败后 303 跳回页面锚点，JSON 返回 JSON）。
  const contentType = request.headers.get('Content-Type') || '';
  const isJson = contentType.includes('application/json');
  const isFormEncoded =
    contentType.includes('application/x-www-form-urlencoded') ||
    contentType.includes('multipart/form-data');
  if (!isJson && !isFormEncoded) {
    return jsonResponse({ error: 'Unsupported content type' }, 415);
  }

  // 表单编码(无 JS 原生提交)的响应形式:303 跳回页面锚点,由静态页面的
  // :target CSS 规则展示成功/失败文案;JSON(fetch 增强)路径维持 JSON 响应。
  const formRedirect = (anchor: string) =>
    new Response(null, {
      status: 303,
      headers: { Location: `${new URL(request.url).origin}/${anchor}` },
    });

  // CF-Connecting-IP 是 Cloudflare 边缘注入的、不可被客户端伪造的真实来源
  // IP header，比信任客户端可控的 X-Forwarded-For 更可靠。本地用 wrangler
  // pages dev 跑的时候这个 header 可能不存在，用 'unknown' 兜底，此时限流
  // 会把所有本地请求算作同一个 IP，这是预期行为，只影响本地调试体验。
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';

  const withinLimit = await checkRateLimit(env.LEADS_KV, clientIp);
  if (!withinLimit) {
    if (!isJson) return formRedirect('#contact-error');
    return jsonResponse({ error: 'Too many requests, please try again later.' }, 429);
  }

  let rawBody: unknown;
  try {
    if (isJson) {
      rawBody = await request.json();
    } else {
      // 表单编码：request.formData() 同时覆盖 urlencoded 和 multipart。
      // 转成普通对象，字段名与 JSON 路径一致（name/email/message/company）。
      // loadedAt 时间戳由前端 JS 在页面加载时写入隐藏 input；无 JS 的原生
      // 提交里这个字段不存在，validatePayload 对"缺失"做显式跳过（原生
      // 提交本身是整页跳转，成本和频率天然低于脚本直 POST，最快提交校验
      // 在 JS 路径上保留即可）。
      const formData = await request.formData();
      rawBody = Object.fromEntries(formData.entries());
    }
  } catch {
    return jsonResponse({ error: 'Invalid request body' }, 400);
  }

  const lead = validatePayload(rawBody, clientIp);
  if (!lead) {
    // 统一的、不透露具体校验细节的错误信息：不区分"邮箱格式错"还是
    // "蜜罐字段非空"还是"提交太快"，这些细节只在服务端日志里区分，
    // 不喂给可能在探测这个端点的脚本。
    if (!isJson) return formRedirect('#contact-error');
    return jsonResponse({ error: 'Submission could not be validated.' }, 400);
  }

  const n8nSucceeded = await forwardToN8n(env, lead);

  if (n8nSucceeded) {
    return isJson ? jsonResponse({ ok: true }, 200) : formRedirect('#contact-submitted');
  }

  // n8n 失败，尝试 KV 兜底。
  const kvSucceeded = await saveToKvFallback(env.LEADS_KV, lead);

  if (kvSucceeded) {
    // 访客侧看到的是和 n8n 成功时完全一样的成功响应：只要线索被两条路径
    // 中的任意一条真正捕获，用户体验上就不应该暴露"后端出了点问题"，
    // 这属于内部可靠性问题，不应该变成用户的困惑或重复提交。
    return isJson ? jsonResponse({ ok: true }, 200) : formRedirect('#contact-submitted');
  }

  // 两条路径都失败，才是真正需要告知访客"这次没成功"的情况。
  console.error('[contact] both n8n forward and KV fallback failed for a submission.');
  if (!isJson) return formRedirect('#contact-error');
  return jsonResponse({ error: 'Unable to process submission right now. Please try again shortly.' }, 502);
}

/**
 * Cloudflare Pages Functions 的入口。用 onRequest（而不是只导出
 * onRequestPost）是为了显式拒绝非 POST 方法：如果只导出 onRequestPost，
 * 其他方法的请求会因为找不到匹配的具名导出而落到 Pages 默认的 404，
 * 语义上不如显式返回 405 + Allow header 清楚，也更方便前端/监控区分
 * "路径不存在" 和 "方法不允许"。
 */
export const onRequest: PagesFunction<Env> = async (context) => {
  if (context.request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...JSON_HEADERS, Allow: 'POST' },
    });
  }

  try {
    return await handlePost(context);
  } catch (err) {
    // 兜底的兜底：任何未预料到的异常都不能把堆栈信息、错误细节返回给
    // 客户端。err 可能包含任意内部状态，这里只记录一个安全的 message
    // 字符串到服务端日志，返回给客户端的永远是通用错误文案。
    const message = err instanceof Error ? err.message : 'unknown error';
    console.error('[contact] unhandled error:', message);
    return jsonResponse({ error: 'Internal error. Please try again shortly.' }, 500);
  }
};
