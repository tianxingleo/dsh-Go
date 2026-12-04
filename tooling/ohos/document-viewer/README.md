# 鸿蒙 PDF 和 DOCX 离线预览

系统文件预览不可用时，应用内网页使用下面的运行时。它们只随鸿蒙 HAP 提供，文档由应用的本地回环服务交给网页。

- [File Viewer 的 DOCX 渲染器](https://github.com/flyfish-dev/docxjs)，`@file-viewer/docx@0.3.43` 的 `dist/docx-preview.min.js`，Apache-2.0。
- [File Viewer 的 PDF 渲染依赖](https://github.com/flyfish-dev/file-viewer)，`@file-viewer/renderer-pdf@3.3.7` 的 `dist/vendor/pdfjs/`，含 PDF.js 5.4.624、来源清单与许可证。
- [JSZip](https://github.com/Stuk/jszip) 3.10.2，使用 MIT 许可。随其浏览器文件分发的 Pako 1.0.11 同样采用 MIT 许可。

更新资源时，在临时目录执行 `npm pack @file-viewer/docx@0.3.43 @file-viewer/renderer-pdf@3.3.7 jszip@3.10.2 pako@1.0.11`，再从仓库运行 `python tooling/ohos/document-viewer/pack.py <临时目录>`。脚本校验归档哈希，将所需文件及许可证写入鸿蒙工程的 `dsh-document-viewer.zip`，并同步一份到应用 `assets/document-viewer/`（随包入库，鸿蒙端从资源加载，不走通道）。
