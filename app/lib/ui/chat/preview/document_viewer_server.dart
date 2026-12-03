import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:archive/archive.dart';

import 'page_server.dart' show pageContentType;

/// Serves the packaged renderer and exactly one document. The unguessable
/// path limits access to the current WebView even though loopback is shared.
class DocumentViewerServer {
  DocumentViewerServer._(this._server, this.url);

  final HttpServer _server;
  final Uri url;

  static Future<DocumentViewerServer> start(Uint8List bundle, File file, {required bool pdf}) async {
    final assets = ZipDecoder().decodeBytes(bundle);
    final random = Random.secure();
    final key = base64Url.encode(List.generate(24, (_) => random.nextInt(256)));
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final root = '/$key/';
    final url = Uri.parse('http://127.0.0.1:${server.port}${root}index.html?format=${pdf ? 'pdf' : 'docx'}');
    server.listen((request) => unawaited(_serve(request, root, assets, file)));
    return DocumentViewerServer._(server, url);
  }

  static Future<void> _serve(HttpRequest request, String root, Archive assets, File file) async {
    final response = request.response;
    final path = request.uri.path;
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    try {
      if (request.method != 'GET' || !path.startsWith(root)) {
        response.statusCode = HttpStatus.notFound;
        return;
      }
      final name = path.substring(root.length);
      if (name == 'document') {
        response.headers.contentType = ContentType.binary;
        await response.addStream(file.openRead());
        return;
      }
      final asset = assets.findFile(name);
      if (asset == null || !asset.isFile) {
        response.statusCode = HttpStatus.notFound;
        return;
      }
      response.headers.set(HttpHeaders.contentTypeHeader, pageContentType(name));
      response.add(asset.content);
    } on IOException {
      // A document can disappear or the WebView can disconnect during a read.
      try {
        response.statusCode = HttpStatus.notFound;
      } on StateError {
        // The response has already started.
      }
    } finally {
      await response.close();
    }
  }

  Future<void> close() async {
    await _server.close(force: true);
  }
}
