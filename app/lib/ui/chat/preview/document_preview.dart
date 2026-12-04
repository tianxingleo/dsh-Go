part of '../artifact_preview.dart';

/// The offline document viewer gave up; [detail] says at which stage
/// (`fetch`, `pdf-open`, …) with the renderer's own message, if any.
class DocumentViewerError implements Exception {
  const DocumentViewerError(this.detail);

  final String? detail;

  @override
  String toString() => 'DocumentViewerError($detail)';
}

class _DocumentPreview extends ConsumerStatefulWidget {
  const _DocumentPreview({super.key, required this.sessionId, required this.artifact, required this.onOpen, this.file});

  final String sessionId;
  final Artifact artifact;
  final VoidCallback? onOpen;

  /// A pre-materialized PDF (an Office file the Host already converted):
  /// shown as-is instead of fetching [artifact].
  final File? file;

  @override
  ConsumerState<_DocumentPreview> createState() => _DocumentPreviewState();
}

class _DocumentPreviewState extends ConsumerState<_DocumentPreview> {
  DocumentViewerServer? _server;
  WebViewController? _controller;
  Object? _error;
  bool _ready = false;
  bool _gone = false;
  late final WebViewGuard _guard = WebViewGuard(
    onGone: (_) {
      if (!mounted || _gone) return;
      setState(() {
        _gone = true;
        _controller = null;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_guard.destroy()));
    },
  );

  @override
  void initState() {
    super.initState();
    unawaited(_start());
  }

  Future<void> _start() async {
    final files = ref.read(artifactFilesProvider);
    final channel = ref.read(filesChannelProvider);
    try {
      final direct = widget.file;
      final File file;
      final bool pdf;
      if (direct != null) {
        file = direct;
        pdf = true;
      } else {
        final artifact = await _absolute(ref, widget.sessionId, widget.artifact);
        file = await files.materialize(widget.sessionId, artifact, maxBytes: _remotePdfBytes);
        pdf = _extensionOf(artifact.path) == 'pdf';
      }
      if (await file.length() > _remotePdfBytes) throw const ArtifactError('workspace-file/too-large');
      if (!mounted) return;
      // HarmonyOS loads the renderer from the app assets: the same bytes
      // never arrive over the method channel on-device.
      final bundle = ref.read(operatingSystemProvider) == 'ohos'
          ? await loadDocumentViewerBundle(rootBundle)
          : await channel.documentViewer();
      if (bundle == null) throw const ArtifactError('document-viewer-assets');
      final server = await DocumentViewerServer.start(bundle, file, pdf: pdf);
      if (!mounted) {
        await server.close();
        return;
      }
      _server = server;
      await _open();
    } catch (error) {
      if (mounted) setState(() => _error = error);
    }
  }

  Future<void> _open() async {
    final url = _server!.url;
    final controller = WebViewController();
    setState(() {
      _controller = controller;
      _ready = false;
      _gone = false;
    });
    try {
      await controller.setJavaScriptMode(JavaScriptMode.unrestricted);
      await controller.setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) =>
              request.url == url.toString() ? NavigationDecision.navigate : NavigationDecision.prevent,
          onWebResourceError: (error) {
            if (error.isForMainFrame == true) _result(controller, 'failed:load');
          },
        ),
      );
      await controller.addJavaScriptChannel(
        'DshDocumentViewer',
        onMessageReceived: (message) {
          _result(controller, message.message);
        },
      );
      if (!mounted || _controller != controller) return;
      await _guard.attach(controller, dark: false, textZoom: 100);
      if (!mounted || _controller != controller) return;
      await controller.loadRequest(url);
    } catch (_) {
      if (mounted && _controller == controller) {
        setState(() => _error = const ArtifactError('document-viewer-webview'));
      }
    }
  }

  void _result(WebViewController controller, String message) {
    if (!mounted || _controller != controller) return;
    if (message == 'ready') {
      setState(() => _ready = true);
    } else if (message == 'failed' || message.startsWith('failed:')) {
      final detail = message.length > 'failed:'.length ? message.substring('failed:'.length) : null;
      setState(() => _error = DocumentViewerError(detail));
    }
  }

  @override
  void dispose() {
    _guard.dispose();
    WebViewGuard.release(_controller);
    unawaited(_server?.close());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_error case final error?) {
      return _noticeFor(error, artifact: widget.artifact, onOpen: widget.onOpen);
    }
    if (_gone) {
      return RendererGone(label: context.l10n.viewPageClosed, onReopen: _open);
    }
    final controller = _controller;
    return Stack(
      fit: StackFit.expand,
      children: [
        if (controller != null) WebViewWidget(key: ObjectKey(controller), controller: controller),
        if (!_ready) const _Spinner(),
      ],
    );
  }
}
