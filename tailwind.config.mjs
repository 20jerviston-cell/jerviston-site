// tailwind.config.mjs
// ============================================================================
// 品牌 token 用语义化命名注册进 Tailwind theme extend，而不是让页面里到处
// 出现 bg-[#0B0D10] 这种硬编码色值。语义化命名(ink / ember / bone / graphite
// / verify)的好处是：以后如果品牌色要微调,只改这一份文件,不用满仓库搜色号；
// 而且命名本身传达了"这个颜色在设计里扮演什么角色",比 "orange-500" 这种
// 数字色阶命名更贴合这是一个营销站而不是设计系统组件库的事实。
//
// 【重要,尚未验证】ember (#E8873B) 作为文字/图标色叠在 ink (#0B0D10) 这种
// 接近纯黑的底色上时,尤其是小字号场景,AA 对比度(WCAG 2.1 要求正文文本
// 至少 4.5:1,大字号/图形元素 3:1)还没有实测验证过。构建时必须用
// 对比度检查工具(比如 https://webaim.org/resources/contrastchecker/ 或者
// Chrome DevTools 的 Accessibility 面板)手动核对一遍,如果不达标,考虑：
// (a) 只在大字号/装饰性元素上用 ember,正文文本用 bone；
// (b) 或者为 ember 单独调一个提亮过的变体专门用于小字。
// 这里先如实注册设计稿给的原始色值,不做任何未经确认的"自动调亮"处理。
// ============================================================================

/** @type {import('tailwindcss').Config} */
export default {
  // content 的具体 glob 需要 Kimi 按最终项目结构调整(取决于 .astro / .tsx
  // 文件实际放在哪个目录),这里给出 Astro 项目的标准约定作为起点。
  content: ['./src/**/*.{astro,html,js,jsx,md,mdx,svelte,ts,tsx,vue}'],
  theme: {
    extend: {
      colors: {
        // 近黑底色,整站的主背景色。
        ink: '#0B0D10',
        // 品牌强调色(橙),用于 CTA、悬停态、关键高亮,小字号使用前见上方
        // 对比度警告。
        ember: '#E8873B',
        // 正文文字色(暖白),在 ink 底色上作为主要文本色。
        bone: '#F4EFE6',
        // 次要/弱化文字色,用于说明文字、meta 信息、禁用态。
        graphite: '#8A9099',
        // 用于"已验证/可信"语境的辅助强调色(青绿),和 ember 区分开,
        // 避免所有强调信息都用同一个颜色导致视觉层级混淆。
        verify: '#4FA8A0',
      },
      fontFamily: {
        // 展示字体:标题、hero 大字号场景。字重和字体文件的实际引入方式
        // (自托管 vs Google Fonts)由 Kimi 按性能预算决定,这里只声明
        // font-family 的 CSS 变量名约定。
        display: ['Fraunces', 'serif'],
        // 正文字体:段落、UI 文案、按钮文字。
        body: ['"IBM Plex Sans"', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
