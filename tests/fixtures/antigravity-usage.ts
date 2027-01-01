/** `agy -p /usage --output-format json` with a weekly quota reported above full. */
export const antigravityOverfullUsage = JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [
    { id: "gemini-weekly", window: "weekly", remaining_fraction: 1.0058185, reset_time: "2027-01-04T09:00:58Z" },
    { id: "gemini-5h", window: "5h", remaining_fraction: 0.9832073, reset_time: "2027-01-02T03:20:35Z" }
  ] },
  { name: "Claude and GPT models", buckets: [
    { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
    { id: "3p-5h", window: "5h", remaining_fraction: 1 }
  ] }
] } } });
