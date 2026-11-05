// All 13 false-balanced sources from the review CommonMark oracle.
export const rawHtmlBoundarySources = [
  "<hr>\n`<pre>`",
  "<hr>\n``<pre>``",
  "<hr>\n`</div><pre>`",
  "<hr>\n\\``<pre>`",
  "<hr>\n`<pre>\\`",
  "<hr>\n`<pre>` trailing",
  "<div>\n`</div><pre>`\n</div>",
  "<hr> `<pre>`",
  "<hr> ``<pre>``",
  "<hr> `</div><pre>`",
  "<hr> \\``<pre>`",
  "<hr> `<pre>\\`",
  "<hr> `<pre>` trailing"
];
