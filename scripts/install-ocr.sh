#!/usr/bin/env bash
set -euo pipefail

destination="${1:?Usage: install-ocr.sh /absolute/path/to/ocr-runtime}"
mkdir -p "$destination/models"
destination="$(realpath "$destination")"
/usr/bin/python3 -m venv --system-site-packages "$destination/venv"
"$destination/venv/bin/python" -m pip --disable-pip-version-check install 'rapidocr==3.8.1' 'onnxruntime==1.23.2'

base=https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.8.0/onnx/PP-OCRv5
download_model() {
  local group="$1" name="$2" digest="$3"
  local location="$destination/models/$name.onnx"
  if [ ! -f "$location" ] || ! printf '%s  %s\n' "$digest" "$location" | sha256sum --check --status; then
    curl --fail --silent --show-error --location --retry 2 "$base/$group/$name.onnx" -o "$location.new"
    printf '%s  %s\n' "$digest" "$location.new" | sha256sum --check
    mv "$location.new" "$location"
  fi
}
download_model det ch_PP-OCRv5_det_mobile 4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae
download_model cls ch_PP-LCNet_x0_25_textline_ori_cls_mobile 54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7
download_model rec ch_PP-OCRv5_rec_mobile 5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5
printf 'PALM_WORK_OCR_PYTHON=%s/venv/bin/python\nPALM_WORK_OCR_MODELS=%s/models\n' "$destination" "$destination"
