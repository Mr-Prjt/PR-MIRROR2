"""生成 OptoDaily 的 PWA 图标（紫色圆角方块 + 白色 O，与网页左上角 logo 一致）。

用法：python scripts/make_icons.py
输出：web/icons/icon-192.png、icon-512.png、icon-maskable-512.png、apple-touch-icon.png
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

BRAND = (79, 70, 229, 255)   # #4f46e5 indigo-600
WHITE = (255, 255, 255, 255)
FONT_CANDIDATES = [
    r"C:\Windows\Fonts\arialbd.ttf",
    r"C:\Windows\Fonts\seguisb.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]

OUT_DIR = Path(__file__).resolve().parent.parent / "web" / "icons"


def load_font(size: int) -> ImageFont.FreeTypeFont:
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    raise SystemExit("找不到可用字体，请修改 FONT_CANDIDATES")


def render(size: int, *, radius_ratio: float, glyph_ratio: float, opaque: bool) -> Image.Image:
    """size 画布；radius_ratio=圆角占边长比例（0 表示方形满铺）；glyph_ratio=字母高度占比。"""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    radius = int(size * radius_ratio)
    if radius > 0:
        draw.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=BRAND)
    else:
        draw.rectangle([0, 0, size, size], fill=BRAND)

    # Arial 的大写字母高度约为字号的 0.716，据此反推字号
    font_size = int(size * glyph_ratio / 0.716)
    font = load_font(font_size)
    draw.text((size / 2, size / 2), "O", font=font, fill=WHITE, anchor="mm")

    if opaque:
        bg = Image.new("RGB", (size, size), BRAND[:3])
        bg.paste(img, (0, 0), img)
        return bg
    return img


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # 普通图标：圆角 + 透明四角
    render(192, radius_ratio=0.22, glyph_ratio=0.56, opaque=False).save(OUT_DIR / "icon-192.png")
    render(512, radius_ratio=0.22, glyph_ratio=0.56, opaque=False).save(OUT_DIR / "icon-512.png")

    # maskable：满铺方形（系统自己裁形状），字母收进安全区
    render(512, radius_ratio=0.0, glyph_ratio=0.40, opaque=False).save(
        OUT_DIR / "icon-maskable-512.png"
    )

    # iOS 桌面图标：满铺方形、不带透明通道（否则 iOS 会填黑底）
    render(180, radius_ratio=0.0, glyph_ratio=0.52, opaque=True).save(
        OUT_DIR / "apple-touch-icon.png"
    )

    for f in sorted(OUT_DIR.iterdir()):
        print(f"{f.name}: {f.stat().st_size} bytes")


if __name__ == "__main__":
    main()