### Why I build

Research has two kinds of work: the thinking (what to ask, how to design the experiment, what the result means) and the routine (parsing instrument files, plotting, formatting, drafting). I build small tools so AI can take more of the routine, and I can spend more of my time on the thinking. I make the decisions; the tools just clear the way.

```mermaid
flowchart LR
    Q["Research question"] --> T["Think: design the experiment"]
    T --> R["Routine: parse, plot, format, draft"]
    R --> I["Interpret the result"]
    I --> Q
    AI(["AI copilot"]) -.-> R
    classDef human fill:#f2f2f2,stroke:#333,color:#111;
    classDef ai fill:#333,stroke:#333,color:#fff;
    class Q,T,I human;
    class R human;
    class AI ai;
```

**Where this shows up**
- **RawView** reads lab instrument files, so plotting isn't a manual step.
- **rstack** keeps a research project moving from idea to write-up.

Others are doing the same: in a Nature Chemical Engineering study of a self-driving lab, an "AI advisor" kept humans in charge of the decisions while AI handled the data, and the polymer they made performed 150% better than one from the previous best method ([UChicago](https://news.uchicago.edu/story/ai-advisor-helps-scientists-steer-autonomous-labs)).
