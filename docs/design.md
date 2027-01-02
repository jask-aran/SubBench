# Design

The rules for the site in `web/`. The tokens are in `web/src/conduit/ui/styles/foundations.css`
(sizes, controls) and at the top of `web/src/site.css` (type styles, distances). Use a token.
Do not write a size in px in a page.

Two books give the tests for a change. From *Don't Make Me Think*: a person knows what a thing
is and what it does without a pause. From *The Design of Everyday Things*: a control shows what
it does, sits beside what it changes, and says what happened.

## Type

One face: Archivo. The wordmark alone is in Druk Wide.

| Style | Use | Size |
|---|---|---|
| `--type-figure` | a headline number | 32 px, semi-expanded |
| `--type-heading` | the title of a figure or a section | 22.5 px, semi-expanded |
| `--type-body` | a sentence | 14 px |
| `--type-row` | rows, controls, tables | 13 px |
| `--type-label` | the name of what follows | 13 px, medium |

- Titles and headline numbers are semi-expanded (112.5%). Text is at normal width.
- All text is in sentence case. There are no spaced capitals.
- Say what a number is under the number, in a few words: "API equivalent value per week".
- A chart's title is its two axes: "Intelligence Index vs tasks per week". It follows what the
  reader chooses. Do not add a sentence that explains the chart.
- A chart has one thing to see first. On Models it is the line of best trade-offs: its models are
  large and bright, and the rest are small and quiet. Show other detail when the reader points at it.

## Space

Four distances. Each has one meaning.

| Token | Between | Size |
|---|---|---|
| `--gap-section` | two topics | 32 px |
| `--gap-page` | the edge of the page and its content | 16 px |
| `--gap-card` | two cards, or a toolbar and its card | 12 px |
| `--gap-control` | two controls | 8 px |

Each card has the same padding on its four sides: `--pad-card`, 20 px (16 px on a phone). The
first and last columns of a table use it too, so the text of all cards starts on one line.

## Borders

- A card has no border. Its fill separates it from the ground.
- A hairline divides parts inside one card.
- A control has a hairline when it holds a value (`Picker`, `Input`, `Segmented`). A chip has none.
- There are two corners: `--radius-surface` for cards and `--radius-control` for controls.

## Controls

| Need | Use |
|---|---|
| one of two or three | `Segmented` |
| one of many | `Picker` |
| on or off | a chip (`sb-chip`) with a check box |
| several on or off | `ToggleMenu` |
| an action | a chip, or `ShareMenu` |

Controls in one row have one height, `--control-sm`.

## Icons

Lucide, with square line ends and a stroke of 2. An icon is there when it says more than the
text beside it, or when there is no text. Do not repeat one icon down a list.

## Figures

A figure (`Figure` in `web/src/app/figure.tsx`) is a chart that a person can share. The card
holds the title, the chart, the address and the source. It holds
no controls. They are in the `Tools` row above it, on the ground.

`ShareMenu` makes the same figure as an image of 2400 × 1536 px, at any window size.

All charts use `web/src/app/charts.ts`:

- Ticks are 13 px. Names and axis titles are 14 px. The names of plans are 16 px.
- The axes fit the data, with a tick about each 40 px up and 64 px across.
- The title of the vertical axis is horizontal, above the axis. Each title says which way is better.
- A line has its name beside it. There is a legend only where there is no room for names.
- Parts that touch have a gap of 1.5 px between them.

### Colour and shape

`web/src/lib/identity.js` holds one rule for all pages:

- The colour is the lab. Labs without a colour of their own are grey.
- The shade is the model. The strongest line of a lab has the full colour. Weaker lines and older
  versions are deeper.
- The shape is the line: Opus, Sonnet and Haiku each keep one shape in all versions.
- A plan is a lighter tint of its lab's colour. The largest plan has the full colour.
- The API price is a dashed line in a deep shade.

A model's look comes from the full list of models. It does not change with the benchmark or the filter.
