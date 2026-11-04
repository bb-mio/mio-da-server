const test = require("node:test");
const assert = require("node:assert");
const { cardHtml, toCsv, ticks } = require("./activeUsersCard");

const weeks = [{ to: "2026-11-09T13:00:00.000Z", users: 1790 }, { to: "2026-11-02T13:00:00.000Z", users: 1762 }];
const bars = [
  { label: "TME Bundle", users: 53, color: "#22C4D3", icon: "tme", note: "Summit, Scale Bundle" },
  { label: "Grow", users: 878, color: "#F45FC5", icon: "mio" },
  { label: "Pro", users: 111, color: "#FFDB6D", icon: "searchie" },
  { label: "No <plan>", users: 0, color: "#8A9A97", icon: null },
];
const card = (over = {}) => cardHtml({ weeks, bars, other: [{ label: "Enterprise", users: 2 }, { label: "Paused", users: 7 }], total: 1790, periodLabel: "Rolling 7 days to Nov 9, 2026", ...over });

test("card: hero number with a lime 'vs last week' chip; a drop turns it red with a down arrow", () => {
  assert.match(card(), /<div class="hero-row"><div class="chip" style="background:#8ADC6D">▲ 28 vs last week<\/div><div class="num">1,790<\/div><\/div>/);
  assert.match(card({ weeks: [{ ...weeks[0], users: 1700 }, weeks[1]] }), /background:#FF8A80">▼ 62 vs last week/);
  assert.match(card({ weeks: [{ ...weeks[0], users: 1762 }, weeks[1]] }), />No change vs last week</);
});

test("card: one bar per plan in its color, labeled with count and %", () => {
  const h = card();
  for (const b of bars.slice(0, 3)) assert.ok(h.includes(`fill="${b.color}"`), `${b.label} bar in ${b.color}`);
  assert.match(h, />878<\/text>\s*<text[^>]*>49%<\/text>/);
});

test("card: each plan name has its white outline icon to the LEFT, at the label's height", () => {
  const h = card();
  assert.match(h, /<div class="pl"><img class="ic" src="data:image\/png;base64,[^"]+" alt="" style="height:15px;width:15\.0px;filter:brightness\(0\) invert\(1\)"><span>TME Bundle<\/span><\/div><div class="note">Summit, Scale Bundle<\/div>/);
  assert.equal((h.match(/class="note"/g) || []).length, 1, "only bars with a note get the small line");
  assert.match(h, /<div class="pl"><img class="ic" src="data:image\/svg\+xml;base64,[^"]+" alt="" style="height:15px;width:22\.0px"><span>Grow<\/span><\/div>/);
  assert.equal((h.match(/<img class="ic"/g) || []).length, 3, "an icon for each of the 3 plans that have one");
  assert.match(h, /<div class="pl"><span>No &lt;plan&gt;<\/span><\/div>/, "no icon, name only");
  assert.match(h, /grid-template-columns:repeat\(4,1fr\)/, "one label slot per bar");
});

test("card: a zero bar draws no column but keeps its slot; small shares read <1%", () => {
  const h = card({ bars: [...bars, { label: "Basic", users: 3, color: "#93A5FF", icon: "searchie" }] });
  assert.match(h, />0<\/text>/);
  assert.match(h, />&lt;1%<\/text>/);
  assert.ok(h.includes("No &lt;plan&gt;") && !h.includes("No <plan>"), "labels are escaped");
  assert.match(h, /\.num \{[^}]*letter-spacing: 3px/, "the big number is spaced out");
  assert.match(h, /<div class="brand"><img src="data:image\/svg\+xml;base64,[^"]+" width="35\.1" height="24"/, "the M logo keeps a real size");
});

test("card: 'N hubs from active members' under the number, scaled down to fit; left out when unknown", () => {
  const h = card({ hubs: 2140 });
  assert.match(h, /<div class="num">1,790<\/div><\/div>\s*<div class="hubs"><b>2,140<\/b>hubs from active members<\/div>/);
  assert.match(h, /\.num \{ font-size: 64px/);
  assert.doesNotMatch(card(), /class="hubs"/);
  assert.match(card({ hubs: 0 }), /<b>0<\/b>hubs from active members/, "zero is a real count");
});

test("card: the Other line under the chart, in Brandon's format", () => {
  assert.match(card(), /<div class="other">Other: Enterprise - 2 members, Paused - 7 members<\/div>/);
  assert.doesNotMatch(card({ other: [] }), /class="other"/);
  assert.match(card({ other: [{ label: "Trial", users: 1 }] }), /Trial - 1 member</);
});

test("ticks: clean 1/2/5 steps that clear the tallest bar", () => {
  assert.deepEqual(ticks(878), [0, 200, 400, 600, 800, 1000]);
  assert.deepEqual(ticks(53), [0, 20, 40, 60]);
  assert.deepEqual(ticks(0), [0, 1]);
});

test("csv: commas, quotes and newlines are quoted; null is empty", () => {
  assert.equal(toCsv(["a", "b"], [["x,y", 'he said "hi"'], [null, "line\nbreak"]]), 'a,b\n"x,y","he said ""hi"""\n,"line\nbreak"\n');
});
