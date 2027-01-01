# Chat typography

`typography.css` is the only text layout for assistant replies. The host owns column width, bubbles, tools, controls, navigation and access to media. Do not add Markdown descendant selectors to another stylesheet.

| Content | Default |
| --- | --- |
| Body | 16px on a 26px line, system sans font with platform CJK fallback |
| Consecutive paragraphs | 16px gap, no extra margin at the first and last edge |
| Paragraph to list, list to paragraph | 4px, 8px |
| h1, h2, h3 | 24, 20, 18px with 16px above and 8, 4, 4px below |
| h4 to h6 | 16px, semibold |
| Lists | Outside marker, 26px indent and 6px content inset, compact nesting |
| Several paragraphs in one list item | 16px gap inside the item |
| Table | 14px text on a 26px line, horizontal separators, 10px vertical cell padding |
| Code block | 14px on a 21px line, keeps indentation and newlines, scrolls long lines |
| Inline code | .92em in prose, lists, tables and headings |
| Quote | Normal body tone and weight, inset with a visible left border |
| Rule | 28px above and below |
| User message | 16px on a 26px line, keeps typed line breaks |

`chat-markdown--desktop` is the compact variant: 14px body on a 22.75px line, 14px paragraph gaps and 13px tables and code.

## Rendering rules

- Render the GFM or CommonMark structure. Do not replace generated text with regular expressions.
- Assistant soft line breaks flow within a paragraph. Blank lines separate paragraphs and hard breaks stay. Keep whitespace in user text and code. Long URLs may wrap. English words split only to prevent overflow.
- Streaming and finished messages use the same path. Blocks that are already closed keep their typography. Do not insert spaces or newlines between network chunks.
- Tables stay real tables in a scroll region the keyboard can reach. Code stays pre/code, with or without a language tag.
- Never execute raw HTML. Links keep noopener and noreferrer. The stylesheet grants no file or network access.

`fixtures.json` has shared input for semantic and browser checks.
