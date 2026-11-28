"""Create a size-limited JPEG preview without changing the original."""
import sys
import warnings

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 24_000_000
warnings.simplefilter('error', Image.DecompressionBombWarning)
with Image.open(sys.argv[1], formats=['JPEG', 'PNG', 'GIF', 'WEBP']) as source:
    image = ImageOps.exif_transpose(source)
    image.thumbnail((480, 360))
    image.convert('RGB').save(sys.stdout.buffer, 'JPEG', quality=72, optimize=True)
