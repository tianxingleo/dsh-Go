import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

import 'package:dsh_app/ui/common/side_insets.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

MediaQueryData _mediaWithCutout(Rect bounds, {Size size = const Size(1440, 960)}) => MediaQueryData(
  size: size,
  displayFeatures: [
    DisplayFeature(bounds: bounds, type: DisplayFeatureType.cutout, state: DisplayFeatureState.unknown),
  ],
);

void main() {
  test('a top-centre MatePad cutout leaves the full horizontal layout available', () {
    final media = _mediaWithCutout(const Rect.fromLTRB(654, 0, 786, 18));
    final horizontalInset = MirroredSideInsets.cutoutInset(media);

    expect(horizontalInset, 0);
    expect(
      MirroredSideInsets.mirror(const EdgeInsets.only(top: 39, bottom: 28), horizontalInset),
      const EdgeInsets.only(top: 39, bottom: 28),
    );
  });

  test('a bottom cutout near one side still contributes no horizontal inset', () {
    final media = _mediaWithCutout(const Rect.fromLTRB(1240, 942, 1372, 960));
    expect(MirroredSideInsets.cutoutInset(media), 0);
  });

  test('left and right cutouts reserve space through their far edge', () {
    final left = _mediaWithCutout(const Rect.fromLTRB(8, 414, 28, 546));
    final right = _mediaWithCutout(const Rect.fromLTRB(1412, 414, 1432, 546));

    expect(MirroredSideInsets.cutoutInset(left), 28);
    expect(MirroredSideInsets.cutoutInset(right), 28);
  });

  test('portrait cutouts contribute no horizontal inset', () {
    final media = _mediaWithCutout(const Rect.fromLTRB(0, 654, 18, 786), size: const Size(960, 1440));
    expect(MirroredSideInsets.cutoutInset(media), 0);
  });
}
