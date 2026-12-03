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
    libarchive) sha=879acd83c3399c7caaee73fe5f7418e06087ab2aaf40af3e99b9e29beb29faee
      url=https://libarchive.org/downloads/libarchive-3.7.7.tar.xz ;;
    jq) sha=fc75b1824aba7a954ef0886371d951c3bf4b6e0a921d1aefc553f309702d6ed1
      url=https://codeload.github.com/jqlang/jq/tar.gz/refs/tags/jq-1.7.1 ;;
    onig) sha=001aa1202e78448f4c0bf1a48c76e556876b36f16d92ce3207eccfd61d99f2a0
      url=https://codeload.github.com/kkos/oniguruma/tar.gz/refs/tags/v6.9.9 ;;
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
