// src/successCard.js
// The "Generate Response" card the bot threads under a Zapier DFY inquiry.
// The button's value carries the SOURCE message ts so the action handler can
// find the original inquiry and dedupe. NOTE: the card text intentionally
// contains "Generate a response?" so successMatch.isDfyInquiry rejects it (we
// must never card our own card).
function buildCard(sourceTs) {
  return {
    text: "🎯 Generate a response?",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "🎯 *DFY inquiry* — generate the verified draft + ticket?" } },
      { type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Generate Response" }, action_id: "gen_success_response", value: sourceTs },
      ] },
    ],
  };
}
module.exports = { buildCard };
