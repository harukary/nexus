-- Opt-in tool/MCP/Skill profile for a Bot's Home Thread only.
-- NULL is equivalent to the backward-compatible "standard" profile.
ALTER TABLE bots ADD COLUMN home_tool_profile_json TEXT CHECK(home_tool_profile_json IS NULL OR json_valid(home_tool_profile_json));
