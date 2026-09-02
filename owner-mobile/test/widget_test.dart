import 'package:flutter_test/flutter_test.dart';
import 'package:owner_mobile/main.dart';

void main() {
  testWidgets('renders owner app', (tester) async {
    await tester.pumpWidget(const OwnerApp());
    expect(find.text('Portal de propietarios'), findsOneWidget);
  });
}
