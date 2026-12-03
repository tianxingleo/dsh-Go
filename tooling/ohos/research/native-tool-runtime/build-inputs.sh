# Shared archive pins for the IEC and CPython candidate builds.
archive_input() {
  local name="$1" destination="$2" sha url
  case "$name" in
    cpython) sha=de1a241a519e0a3374fea98988d0b52c886743f9d953f23be8269cc7b59c5fab
      url=https://www.python.org/ftp/python/3.12.15/Python-3.12.15.tgz ;;
    openssl) sha=67ebca7e50d17383028045486653492195b83db95f8558709701bb47b5c1ef81
      url=https://github.com/openssl/openssl/releases/download/openssl-3.0.22/openssl-3.0.22.tar.gz ;;
    sqlite) sha=a9502b2794ccf24685e6c4964df08944eed7d76aa0715870b3b62709b13a3fcb
      url=https://codeload.github.com/sqlite/sqlite/tar.gz/refs/tags/version-3.45.3 ;;
    bzip2) sha=ab5a03176ee106d3f0fa90e381da478ddae405918153cca248e682cd0c4a2269
      url=https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz ;;
    xz) sha=aeba3e03bf8140ddedf62a0a367158340520f6b384f75ca6045ccc6c0d43fd5c
      url=https://tukaani.org/xz/xz-5.4.6.tar.gz ;;
    zlib) sha=17e88863f3600672ab49182f217281b6fc4d3c762bde361935e436a95214d05c
      url=https://codeload.github.com/madler/zlib/tar.gz/refs/tags/v1.3.1 ;;
    curl) sha=d54dd598bf05927a726deb38df31c6a255ba83ff1de57c5d1464dac3ed8f44a1
      url=https://curl.se/download/curl-8.22.0.tar.gz ;;
    mbedtls) sha=bc54b818e87f49c0b3281dd85d24adaede0e63b4e822e3fbd49c005a38b9595b
      url=https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-3.6.8/mbedtls-3.6.8.tar.bz2 ;;
    libarchive) sha=879acd83c3399c7caaee73fe5f7418e06087ab2aaf40af3e99b9e29beb29faee
      url=https://libarchive.org/downloads/libarchive-3.7.7.tar.xz ;;
    jq) sha=fc75b1824aba7a954ef0886371d951c3bf4b6e0a921d1aefc553f309702d6ed1
      url=https://codeload.github.com/jqlang/jq/tar.gz/refs/tags/jq-1.7.1 ;;
    onig) sha=001aa1202e78448f4c0bf1a48c76e556876b36f16d92ce3207eccfd61d99f2a0
      url=https://codeload.github.com/kkos/oniguruma/tar.gz/refs/tags/v6.9.9 ;;
    numpy-2.1.3.tar.gz) sha=aa08e04e08aaf974d4458def539dece0d28146d866a39da5639596f4921fd761
      url=https://files.pythonhosted.org/packages/25/ca/1166b75c21abd1da445b97bf1fa2f14f423c6cfb4fc7c4ef31dccf9f6a94/numpy-2.1.3.tar.gz ;;
    Cython-3.0.12-py2.py3-none-any.whl) sha=0038c9bae46c459669390e53a1ec115f8096b2e4647ae007ff1bf4e6dee92806
      url=https://files.pythonhosted.org/packages/27/6b/7c87867d255cbce8167ed99fc65635e9395d2af0f0c915428f5b17ec412d/Cython-3.0.12-py2.py3-none-any.whl ;;
    alpine-minirootfs-3.20.3-aarch64.tar.gz) sha=041fa34a81788242df9e78fa69b97ab45b8ec47ddbf88864755610414a7bf3de
      url=https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/aarch64/alpine-minirootfs-3.20.3-aarch64.tar.gz ;;
    libxml2-2.13.5.tar.gz) sha=87d681718760ba42e749a61482d71b34d1d566843e9ade39a73fea92caf8293b
      url=https://codeload.github.com/GNOME/libxml2/tar.gz/refs/tags/v2.13.5 ;;
    libxslt-1.1.42.tar.gz) sha=a86658443be115694a78c7d1d760334aa590280a13a5de3024115b63bb61744c
      url=https://codeload.github.com/GNOME/libxslt/tar.gz/refs/tags/v1.1.42 ;;
    lxml-5.3.0.tar.gz) sha=4e109ca30d1edec1ac60cdbe341905dc3b8f55b16855e03a54aaf59e51ec8c6f
      url=https://files.pythonhosted.org/packages/e7/6b/20c3a4b24751377aaa6307eb230b66701024012c29dd374999cc92983269/lxml-5.3.0.tar.gz ;;
    setuptools-80.9.0-py3-none-any.whl) sha=062d34222ad13e0cc312a4c02d73f059e86a4acbfbdea8f8f76b28c99f306922
      url=https://files.pythonhosted.org/packages/a3/dc/17031897dae0efacfea57dfd3a82fdd2a2aeb58e0ff71b77b87e44edc772/setuptools-80.9.0-py3-none-any.whl ;;
    libpng-1.6.44.tar.gz) sha=0ef5b633d0c65f780c4fced27ff832998e71478c13b45dfb6e94f23a82f64f7c
      url=https://codeload.github.com/pnggroup/libpng/tar.gz/refs/tags/v1.6.44 ;;
    libjpeg-turbo-3.0.4.tar.gz) sha=0270f9496ad6d69e743f1e7b9e3e9398f5b4d606b6a47744df4b73df50f62e38
      url=https://codeload.github.com/libjpeg-turbo/libjpeg-turbo/tar.gz/refs/tags/3.0.4 ;;
    Pillow-11.0.0.tar.gz) sha=f60959120cac783dc39be7e093bff8f9dcbb5be58bcc1372c57492f748a3b759
      url=https://codeload.github.com/python-pillow/Pillow/tar.gz/refs/tags/11.0.0 ;;
    pandas-2.2.3.tar.gz) sha=4f18ba62b61d7e192368b84517265a99b4d7ee8912f8708660fb4a366cc82667
      url=https://files.pythonhosted.org/packages/9c/d6/9f8431bacc2e19dca897724cd097b1bb224a6ad5433784a44b587c7c13af/pandas-2.2.3.tar.gz ;;
    libffi-release-3.4.6.tar.gz) sha=b0dea9df23c863a7a50e825440f3ebffabd65df1497108e5d437747843895a4e
      url=https://github.com/libffi/libffi/releases/download/v3.4.6/libffi-3.4.6.tar.gz ;;
    meson-1.7.2-py3-none-any.whl) sha=82c6818dc81743c96de3a458f06175776ebfde4081195ea31ea6971838f25e38
      url=https://files.pythonhosted.org/packages/e5/2b/46bda4ef5a7ae4135dbfe27fc0368c44e5a349a897a54fdf2cedb8dcb66e/meson-1.7.2-py3-none-any.whl ;;
    meson_python-0.17.1-py3-none-any.whl) sha=30a75c52578ef14aff8392677b09c39346e0a24d2b2c6204b8ed30583c11269c
      url=https://files.pythonhosted.org/packages/7d/ec/40c0ddd29ef4daa6689a2b9c5ced47d5b58fa54ae149b19e9a97f4979c8c/meson_python-0.17.1-py3-none-any.whl ;;
    versioneer-0.29-py3-none-any.whl) sha=0f1a137bb5d6811e96a79bb0486798aeae9b9c6efc24b389659cebb0ee396cb9
      url=https://files.pythonhosted.org/packages/b0/79/f0f1ca286b78f6f33c521a36b5cbd5bd697c0d66217d8856f443aeb9dd77/versioneer-0.29-py3-none-any.whl ;;
    python_dateutil-2.9.0.post0-py2.py3-none-any.whl) sha=a8b2bc7bffae282281c8140a97d3aa9c14da0b136dfe83f850eea9a5f7470427
      url=https://files.pythonhosted.org/packages/ec/57/56b9bcc3c9c6a792fcbaf139543cee77261f3651ca9da0c93f5c1221264b/python_dateutil-2.9.0.post0-py2.py3-none-any.whl ;;
    pytz-2025.2-py2.py3-none-any.whl) sha=5ddf76296dd8c44c26eb8f4b6f35488f3ccbf6fbbd7adee0b7262d43f0ec2f00
      url=https://files.pythonhosted.org/packages/81/c4/34e93fe5f5429d7570ec1fa436f1986fb1f00c3e0f43a589fe2bbcd22c3f/pytz-2025.2-py2.py3-none-any.whl ;;
    tzdata-2025.2-py2.py3-none-any.whl) sha=1a403fada01ff9221ca8044d701868fa132215d84beb92242d9acd2147f667a8
      url=https://files.pythonhosted.org/packages/5c/23/c7abc0ca0a1526a0774eca151daeb8de62ec457e77262b66b359c3c7679e/tzdata-2025.2-py2.py3-none-any.whl ;;
    six-1.17.0-py2.py3-none-any.whl) sha=4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274
      url=https://files.pythonhosted.org/packages/b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl ;;
    packaging-24.2-py3-none-any.whl) sha=09abb1bccd265c01f4a3aa3f7a7db064b36514d2cba19a2f694fe6150451a759
      url=https://files.pythonhosted.org/packages/88/ef/eb23f262cca3c0c4eb7ab1933c3b1f03d021f2c48f54763065b6f0e321be/packaging-24.2-py3-none-any.whl ;;
    pybind11-2.13.6-py3-none-any.whl) sha=237c41e29157b962835d356b370ededd57594a26d5894a795960f0047cb5caf5
      url=https://files.pythonhosted.org/packages/13/2f/0f24b288e2ce56f51c920137620b4434a38fd80583dbbe24fc2a1656c388/pybind11-2.13.6-py3-none-any.whl ;;
    cycler-0.12.1-py3-none-any.whl) sha=85cef7cff222d8644161529808465972e51340599459b8ac3ccbac5a854e0d30
      url=https://files.pythonhosted.org/packages/e7/05/c19819d5e3d95294a6f5947fb9b9629efb316b96de511b418c53d245aae6/cycler-0.12.1-py3-none-any.whl ;;
    contourpy-1.3.1.tar.gz) sha=dfd97abd83335045a913e3bcc4a09c0ceadbe66580cf573fe961f4a825efa699
      url=https://files.pythonhosted.org/packages/25/c2/fc7193cc5383637ff390a712e88e4ded0452c9fbcf84abe3de5ea3df1866/contourpy-1.3.1.tar.gz ;;
    fonttools-4.55.3-py3-none-any.whl) sha=f412604ccbeee81b091b420272841e5ec5ef68967a9790e80bffd0e30b8e2977
      url=https://files.pythonhosted.org/packages/99/3b/406d17b1f63e04a82aa621936e6e1c53a8c05458abd66300ac85ea7f9ae9/fonttools-4.55.3-py3-none-any.whl ;;
    pyparsing-3.2.0-py3-none-any.whl) sha=93d9577b88da0bbea8cc8334ee8b918ed014968fd2ec383e868fb8afb1ccef84
      url=https://files.pythonhosted.org/packages/be/ec/2eb3cd785efd67806c46c13a17339708ddc346cbb684eade7a6e6f79536a/pyparsing-3.2.0-py3-none-any.whl ;;
    matplotlib-3.9.2.tar.gz) sha=96ab43906269ca64a6366934106fa01534454a69e471b7bf3d79083981aaab92
      url=https://files.pythonhosted.org/packages/9e/d8/3d7f706c69e024d4287c1110d74f7dabac91d9843b99eadc90de9efc8869/matplotlib-3.9.2.tar.gz ;;
    kiwisolver-1.4.7.tar.gz) sha=9893ff81bd7107f7b685d3017cc6583daadb4fc26e4a888350df530e41980a60
      url=https://files.pythonhosted.org/packages/85/4d/2255e1c76304cbd60b48cee302b66d1dde4468dc5b1160e4b7cb43778f2a/kiwisolver-1.4.7.tar.gz ;;
    cppy-1.3.1-py3-none-any.whl) sha=7ca132b6ef6187384738804bd3a453d4eab7e3274df6dcd35e5d92aae3404717
      url=https://files.pythonhosted.org/packages/8b/3c/823fda3f226d84f983e48005527a6dd2dc365220ac4f098b770779d9f4a1/cppy-1.3.1-py3-none-any.whl ;;
    freetype-2.13.3.tar.xz) sha=0550350666d427c74daeb85d5ac7bb353acba5f76956395995311a9c6f063289
      url=https://download.savannah.gnu.org/releases/freetype/freetype-2.13.3.tar.xz ;;
    qhull-8.0.2.tar.gz) sha=8774e9a12c70b0180b95d6b0b563c5aa4bea8d5960c15e18ae3b6d2521d64f8b
      url=https://codeload.github.com/qhull/qhull/tar.gz/refs/tags/v8.0.2 ;;
    OpenBLAS-0.3.28.tar.gz) sha=f1003466ad074e9b0c8d421a204121100b0751c96fc6fcf3d1456bd12f8a00a1
      url=https://codeload.github.com/OpenMathLib/OpenBLAS/tar.gz/refs/tags/v0.3.28 ;;
    scipy-1.14.1.tar.gz) sha=5a275584e726026a5699459aa72f828a610821006228e841b94275c4a7c08417
      url=https://files.pythonhosted.org/packages/62/11/4d44a1f274e002784e4dbdb81e0ea96d2de2d1045b2132d5af62cc31fd28/scipy-1.14.1.tar.gz ;;
    numpy-2.1.3-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl) sha=2312b2aa89e1f43ecea6da6ea9a810d06aae08321609d8dc0d0eda6d946a541b
      url=https://files.pythonhosted.org/packages/9e/3e/3757f304c704f2f0294a6b8340fcf2be244038be07da4cccf390fa678a9f/numpy-2.1.3-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl ;;
    gcc-11-20211120-COPYING3) sha=8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903
      url=https://raw.githubusercontent.com/gcc-mirror/gcc/c2079b9a7879ec4da5632f7282fa5732404af8c5/COPYING3 ;;
    gcc-11-20211120-COPYING.RUNTIME) sha=9d6b43ce4d8de0c878bf16b54d8e7a10d9bd42b75178153e3af6a815bdc90f74
      url=https://raw.githubusercontent.com/gcc-mirror/gcc/c2079b9a7879ec4da5632f7282fa5732404af8c5/COPYING.RUNTIME ;;
    *) printf 'Unknown build input: %s\n' "$name" >&2; return 2 ;;
  esac
  if [[ -n "$SOURCE_CACHE" ]]; then
    cp -- "$SOURCE_CACHE/$name" "$destination"
  else
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --connect-timeout 15 --max-time 180 -o "$destination" "$url"
  fi
  if ! printf '%s  %s\n' "$sha" "$destination" | sha256sum --check --status; then
    printf 'Source SHA-256 mismatch for %s\n' "$name" >&2
    return 1
  fi
  printf '%s %s %s\n' "$name" "$sha" "$url" >> "$WORK/artifacts/sources.txt"
}
