import 'package:dsh_app/ui/chat/preview/document_viewer_bundle.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeBundle extends AssetBundle {
  _FakeBundle(this._bytes);

  final Uint8List? _bytes;
  String? lastKey;

  @override
  Future<ByteData> load(String key) async {
    lastKey = key;
    final bytes = _bytes;
    if (bytes == null) throw FlutterError('missing asset');
    return ByteData.sublistView(bytes);
  }

  @override
  Future<T> loadStructuredData<T>(String key, Future<T> Function(String value) parser) =>
      throw UnimplementedError();
}

void main() {
  test('viewer bundle passes through asset bytes', () async {
    final bundle = _FakeBundle(Uint8List.fromList([1, 2, 3]));
    final bytes = await loadDocumentViewerBundle(bundle);
    expect(bytes, [1, 2, 3]);
    expect(bundle.lastKey, 'assets/document-viewer/dsh-document-viewer.zip');
  });

  test('viewer bundle is null when the asset is missing', () async {
    expect(await loadDocumentViewerBundle(_FakeBundle(null)), isNull);
  });
}
