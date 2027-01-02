"""Offline checks for the TypeScript shape used by desktop consumers."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("icons", Path(__file__).with_name("desktop-generate-icons.py"))
icons = importlib.util.module_from_spec(spec)
spec.loader.exec_module(icons)


class IconGenerationTest(unittest.TestCase):
    def test_names_attributes_and_trailing_commas_are_stable(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(icons, "NAMES", ["test-icon", "one"]):
            root = Path(folder)
            for name in icons.NAMES:
                (root / (name + ".svg")).write_text(
                    '<svg viewBox="0 0 24 24"><path stroke-width="2" d="M0 0" /></svg>'
                )
            target = root / "icons.ts"
            icons.generate(root, target)
            body = target.read_text().split("export const lucideIcons = ")[1].split(" as const;")[0]
            row = '''[
    [
      "path",
      {
        strokeWidth: "2",
        d: "M0 0",
      },
    ],
  ],'''
            self.assertEqual(body, '{\n  "test-icon": ' + row + '\n  one: ' + row + '\n}')

    def test_unknown_elements_or_interactive_attributes_leave_output_untouched(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(icons, "NAMES", ["sample"]):
            root = Path(folder)
            target = root / "icons.ts"
            target.write_text("previous")
            for node in ('<a/>', '<path href="x"/>', '<path onLoad="x"/>', '<path style="x"/>'):
                with self.subTest(node=node):
                    (root / "sample.svg").write_text('<svg viewBox="0 0 24 24">' + node + '</svg>')
                    with self.assertRaises(ValueError):
                        icons.generate(root, target)
                    self.assertEqual(target.read_text(), "previous")


if __name__ == "__main__":
    unittest.main()
