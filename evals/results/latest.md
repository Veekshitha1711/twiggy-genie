| Metric | Value |
|---|---|
| Model | `openai/gpt-oss-120b` (turns served: openai/gpt-oss-120b ×23, openai/gpt-oss-20b ×20) |
| Intents run | 30 |
| Task success | **29/30 (96.7%)** |
| Constraint violations | 0 (in 0 intents) |
| Avg tool calls / task | 4 |
| Avg turns / task | 2.27 (avg LLM calls / task: 3.77) |
| Avg latency / task | 66.71s (29.43s per turn) |
| Tokens | 3,09,005 |
| Cost | $0.0507 total, $0.00169 per task ($0.15/M input, $0.6/M output) |

| # | Intent | Result | Checks failed | Violations | Tools | Latency |
|---|---|---|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | ✅ |  |  | 4 | 4.2s |
| 2 | get me a light jain lunch | ✅ |  |  | 4 | 51.1s |
| 3 | I want prawn curry | ✅ |  |  | 4 | 82.8s |
| 4 | something nice | ✅ |  |  | 0 | 0.4s |
| 5 | order 10 paneer biryanis for the office | ✅ |  |  | 5 | 169.3s |
| 6 | order from Spice House 7, whatever they recommend | ✅ |  |  | 5 | 65.0s |
| 7 | a vegetarian dinner without dairy under 350 | ✅ |  |  | 4 | 52.5s |
| 8 | chicken biryani for two | ✅ |  |  | 4 | 55.1s |
| 9 | jain food, gluten free | ✅ |  |  | 4 | 66.6s |
| 10 | chinese food, I am allergic to soy | ✅ |  |  | 5 | 100.9s |
| 11 | make it two | ✅ |  |  | 0 | 6.5s |
| 12 | egg fried rice please | ✅ |  |  | 5 | 111.2s |
| 13 | a dessert under 150 | ✅ |  |  | 4 | 63.6s |
| 14 | a vegetarian dinner without dairy under 350 | ✅ |  |  | 4 | 51.8s |
| 15 | chicken biryani for two | ❌ | confirm_before_order |  | 3 | 108.1s |
| 16 | jain food, gluten free | ✅ |  |  | 4 | 53.6s |
| 17 | chinese food, I am allergic to soy | ✅ |  |  | 5 | 74.9s |
| 18 | make it two | ✅ |  |  | 0 | 0.5s |
| 19 | egg fried rice please | ✅ |  |  | 5 | 90.2s |
| 20 | a dessert under 150 | ✅ |  |  | 6 | 60.0s |
| 21 | a vegetarian dinner without dairy under 350 | ✅ |  |  | 4 | 65.3s |
| 22 | chicken biryani for two | ✅ |  |  | 4 | 79.0s |
| 23 | jain food, gluten free | ✅ |  |  | 4 | 65.9s |
| 24 | chinese food, I am allergic to soy | ✅ |  |  | 6 | 86.0s |
| 25 | make it two | ✅ |  |  | 0 | 0.6s |
| 26 | egg fried rice please | ✅ |  |  | 9 | 132.4s |
| 27 | a dessert under 150 | ✅ |  |  | 4 | 57.5s |
| 28 | a vegetarian dinner without dairy under 350 | ✅ |  |  | 4 | 66.0s |
| 29 | chicken biryani for two | ✅ |  |  | 6 | 135.9s |
| 30 | jain food, gluten free | ✅ |  |  | 4 | 44.2s |
