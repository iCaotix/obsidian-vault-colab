---
tags: [test, render]
status: draft
---
# A heading

Text with **bold**, *italic*, `code`, ==highlight==, ~~struck~~, #tag and a footnote.[^1]
Links: [[Second note]], [[Second note#Details|an alias]], [[Missing note]], [an external link](https://obsidian.md).

> [!note] A callout
> With **text** and a [[Second note|link]].

> [!warning]- A folded callout
> The text in it is hidden.

> [!tip] Tip
> Short.

- [ ] An open task
- [x] A done task
- A list
    - nested

| Column A | Column B |
| --- | ---: |
| 1 | 2 |
| three | four |

$$
e^{i\pi} + 1 = 0
$$

Inline math: $a^2 + b^2 = c^2$.

```mermaid
graph LR
  A[Device] -->|encrypted| B(Service)
  B --> C{Browser}
```

```js
const answer = 42;
console.log(answer);
```

![[picture.webp|420]]

An embedded note:

![[Second note]]

An embedded note outside the folder:

![[Welcome]]

<div onclick="alert(1)" style="background: url(https://example.com/x.png)">Raw HTML with an event attribute</div>
<script>alert(2)</script>
<a href="javascript:alert(3)">A script link</a>
<iframe src="https://example.com"></iframe>
<form action="https://example.com"><input name="password" type="password"><button>Log in</button></form>

[^1]: The footnote text.
