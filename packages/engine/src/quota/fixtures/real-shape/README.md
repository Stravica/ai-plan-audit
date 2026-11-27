# Synthetic real-shape rate fixture

This fixture is synthetic. It mirrors the `token_count` and `rate_limits` field relationships in Codex CLI 0.166.0 rollouts, using invented account ids, timestamps, percentages and token records. It contains no captured line or user data.

`shape.json` describes 212 observations across two synthetic accounts and two invented model scopes, with 204 records. Its 208 adjacent observation pairs are approximately a 1:100 scale of the supplied pair counts: 9 usable, 12 crossing a reset and 187 with no rise. The common window counts use the same scale: 206 `7d` observations and 4 `5h` observations. Both rare `0m` observations are retained rather than rounded away, so that series remains covered.

The primary `7d` series spans 40 ISO weeks. It has one usable pair in each of nine weeks, including three of the four baseline weeks, and no usable pair in the current week. This pins the exact condition behind its status: historical usable pairs do not make the summary current.
