#!/usr/bin/env bash
# extract-frames.sh
# ============================================================================
# 从 Higgsfield 生成的 hero 视频里,抽出两档 WebP 帧序列图片(桌面档 + 移动档),
# 供 scroll-film.ts 在运行时按 viewport 分档加载。
#
# 【只在本地跑一次,产物直接提交进仓库】
# 这个脚本不属于 Cloudflare Pages 的构建流程(build command 里不应该出现它)。
# Cloudflare Pages 的构建环境没有 ffmpeg,也不应该在每次构建时重新抽帧
# (抽帧本身依赖固定不变的源视频文件,结果是确定性的,没必要每次构建重算)。
# 正确流程是:开发者在本机装好 ffmpeg 后跑这个脚本一次,把生成的
# desktop/ 和 mobile/ 两个目录当成静态资源提交进仓库(或者上传到对象存储,
# 由 HeroScrollFilm.astro 的 desktopFramesBase / mobileFramesBase 指向
# 那个地址),之后就不再需要重新跑,除非源视频换了。
#
# 依赖:ffmpeg、ffprobe(通常随 ffmpeg 一起安装),两者都需要支持 libwebp
# 编码(主流 ffmpeg 发行版默认自带)。
#
# 用法:
#   ./extract-frames.sh path/to/hero-source.mp4 path/to/output-dir
#
# 产物:
#   <output-dir>/desktop/frame-0000.webp ... frame-0109.webp (~110 帧, ~1280px 宽)
#   <output-dir>/mobile/frame-0000.webp  ... frame-0069.webp (~70 帧, ~640px 宽)
# ============================================================================

set -euo pipefail

# ---------------------------------------------------------------------------
# 参数与可调常量
# ---------------------------------------------------------------------------

SOURCE_VIDEO="${1:?Usage: extract-frames.sh <source-video> <output-dir>}"
OUTPUT_DIR="${2:?Usage: extract-frames.sh <source-video> <output-dir>}"

DESKTOP_WIDTH=1280
DESKTOP_FRAME_COUNT=110

MOBILE_WIDTH=640
MOBILE_FRAME_COUNT=70

# WebP 有损编码质量(0-100)。80 是清晰度和体积之间一个合理的起点,
# 如果最终两档总体积超出下面的预算,先尝试把这个值调低到 70-75,
# 通常肉眼差别很小,但体积能明显下降;不要一开始就用 100(体积暴涨,
# 且视觉上和 85+ 相比几乎没有可感知提升)。
WEBP_QUALITY=80

# above-the-fold(desktop 档全部帧 + poster)目标预算:~2-3MB。
# lazy-loaded(mobile 档,以及 desktop 档里除了帧 0 之外的部分实际上也是
# 懒加载,但这里按"档位"整体粗略核算,不按单帧区分)目标预算:~5-8MB。
# 这两个数字是给操作者肉眼核对用的参考线,脚本本身不会因为超出预算而
# 失败退出,只会在最后打印出来让人决定要不要调 WEBP_QUALITY 重跑。

# ---------------------------------------------------------------------------
# 依赖检查
# ---------------------------------------------------------------------------

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "错误:未找到 ffmpeg,请先安装(macOS: brew install ffmpeg / Windows: choco install ffmpeg)。" >&2
  exit 1
fi

if ! command -v ffprobe >/dev/null 2>&1; then
  echo "错误:未找到 ffprobe(通常和 ffmpeg 一起安装)。" >&2
  exit 1
fi

if [ ! -f "$SOURCE_VIDEO" ]; then
  echo "错误:源视频文件不存在: $SOURCE_VIDEO" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 读取源视频时长,反推每一档需要的抽帧 fps
# ---------------------------------------------------------------------------
# 思路:总帧数 = 时长(秒) x fps,所以 fps = 总帧数 / 时长。
# 用 -vf fps=<computed_fps> 让 ffmpeg 按均匀时间间隔抽帧,而不是按固定
# 帧号抽(源视频本身的帧率和抽帧目标帧率大概率不同,均匀时间间隔抽帧
# 才能让最终序列在"滚动播放"时观感均匀,不会前半段快后半段慢)。

DURATION_SECONDS=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$SOURCE_VIDEO")

if [ -z "$DURATION_SECONDS" ] || [ "$DURATION_SECONDS" = "N/A" ]; then
  echo "错误:无法从源视频读取时长,请确认文件未损坏。" >&2
  exit 1
fi

# 用 awk 做浮点除法(bash 本身不支持浮点运算)。
DESKTOP_FPS=$(awk -v c="$DESKTOP_FRAME_COUNT" -v d="$DURATION_SECONDS" 'BEGIN { printf "%.6f", c / d }')
MOBILE_FPS=$(awk -v c="$MOBILE_FRAME_COUNT" -v d="$DURATION_SECONDS" 'BEGIN { printf "%.6f", c / d }')

echo "源视频时长: ${DURATION_SECONDS}s"
echo "桌面档目标 fps: ${DESKTOP_FPS} (约 ${DESKTOP_FRAME_COUNT} 帧, 宽度 ${DESKTOP_WIDTH}px)"
echo "移动档目标 fps: ${MOBILE_FPS} (约 ${MOBILE_FRAME_COUNT} 帧, 宽度 ${MOBILE_WIDTH}px)"

# ---------------------------------------------------------------------------
# 输出目录
# ---------------------------------------------------------------------------

DESKTOP_DIR="${OUTPUT_DIR}/desktop"
MOBILE_DIR="${OUTPUT_DIR}/mobile"

mkdir -p "$DESKTOP_DIR" "$MOBILE_DIR"

# ---------------------------------------------------------------------------
# 抽帧:桌面档
# ---------------------------------------------------------------------------
# -vf "fps=...,scale=W:-2" : 先按计算出的 fps 均匀抽帧,再等比缩放到目标宽度
#   (-2 表示高度按宽度等比计算,且强制为偶数,webp/大多数编码器要求偶数尺寸)。
# -vsync 0 : 避免 ffmpeg 为了凑帧率去重复或丢弃帧,严格按 fps 滤镜结果输出。
# frame-%04d.webp : 4 位零填充文件名,和 scroll-film.ts 里
#   `String(frameIndex).padStart(4, '0')` 的约定保持一致。
# -start_number 0 : 让文件名从 frame-0000 开始,和代码里"帧 0 是第一帧"的
#   索引约定对齐,避免 ffmpeg 默认从 1 开始编号导致的偏移 bug。

echo ""
echo "正在抽取桌面档帧..."
ffmpeg -y -i "$SOURCE_VIDEO" \
  -vf "fps=${DESKTOP_FPS},scale=${DESKTOP_WIDTH}:-2" \
  -vsync 0 \
  -start_number 0 \
  -c:v libwebp -quality "$WEBP_QUALITY" \
  "${DESKTOP_DIR}/frame-%04d.webp"

# ---------------------------------------------------------------------------
# 抽帧:移动档
# ---------------------------------------------------------------------------

echo ""
echo "正在抽取移动档帧..."
ffmpeg -y -i "$SOURCE_VIDEO" \
  -vf "fps=${MOBILE_FPS},scale=${MOBILE_WIDTH}:-2" \
  -vsync 0 \
  -start_number 0 \
  -c:v libwebp -quality "$WEBP_QUALITY" \
  "${MOBILE_DIR}/frame-%04d.webp"

# ---------------------------------------------------------------------------
# 体积核对:打印每一档的总字节数,方便操作者对照预算判断要不要调质量重跑
# ---------------------------------------------------------------------------

# du -sk 输出以 KB 为单位的目录总大小,跨平台(macOS/Linux)行为一致，
# 比某些 -sh 的人类可读格式更适合脚本内做数值比较。这里只是展示，
# 没有做自动失败判断，因为"预算是否可接受"最终是人的判断，不应该
# 被脚本武断地 exit 1。

desktop_kb=$(du -sk "$DESKTOP_DIR" | cut -f1)
mobile_kb=$(du -sk "$MOBILE_DIR" | cut -f1)

desktop_mb=$(awk -v k="$desktop_kb" 'BEGIN { printf "%.2f", k / 1024 }')
mobile_mb=$(awk -v k="$mobile_kb" 'BEGIN { printf "%.2f", k / 1024 }')

echo ""
echo "============================================================"
echo "桌面档总体积: ${desktop_mb} MB (预算参考: 首屏加载部分应落在 ~2-3MB 左右)"
echo "移动档总体积: ${mobile_mb} MB (预算参考: 懒加载部分整体应落在 ~5-8MB 左右)"
echo "============================================================"
echo ""
echo "如果超出预算,优先尝试把脚本顶部的 WEBP_QUALITY 调低(比如 80 -> 70),"
echo "而不是减少帧数,减少帧数会让 scrubbing 动效在快速滚动时出现明显跳帧。"
