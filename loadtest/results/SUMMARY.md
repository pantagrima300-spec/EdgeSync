Median of the runs, with (min-max) across runs. Latency in ms, measured sender-to-receiver on one clock.

| scenario | runs | peers up | delivery % | p50 | p95 | p99 | max | deliveries/s | relay peak MB | relay mean cores |
|---|---|---|---|---|---|---|---|---|---|---|
| floor-100 | 3 | 100 (100-100)/100 | 100 (100-100) | 1.086 (1.065-1.248) | 2.215 (2.215-2.351) | 3.425 (3.228-4.093) | 6.9 (5.3-7.2) | 1980 (1980-1980) | 10 (10-10) | 0 (0-0) |
| A-100 | 3 | 100 (100-100)/100 | 100 (100-100) | 1.377 (1.324-1.462) | 2.545 (2.351-2.648) | 3.635 (3.228-4.344) | 13.7 (4.8-19.1) | 1980 (1980-1980) | 24 (24-24) | 0.26 (0.14-0.27) |
| A-400 | 3 | 400 (400-400)/400 | 100 (100-100) | 2.81 (2.701-2.81) | 4.99 (4.892-5.295) | 7.127 (6.987-7.414) | 15.9 (13-17.7) | 7979 (7978-7979) | 51 (50-51) | 0.29 (0.19-0.35) |
| B-500 | 3 | 500 (500-500)/500 | 100 (100-100) | 0.232 (0.223-0.266) | 0.38 (0.373-0.42) | 0.554 (0.532-0.624) | 5.3 (3.6-10.6) | 4000 (4000-4000) | 78 (77-78) | 0.37 (0.33-0.41) |
| B-1000 | 3 | 1000 (1000-1000)/1000 | 100 (100-100) | 0.227 (0.223-0.266) | 0.365 (0.358-0.412) | 0.554 (0.512-0.588) | 6.3 (5.8-7.5) | 8000 (7999-8000) | 144 (139-146) | 0.73 (0.6-0.85) |
| B-2000 | 3 | 2000 (2000-2000)/2000 | 100 (100-100) | 0.223 (0.223-0.283) | 0.358 (0.358-0.428) | 0.532 (0.492-0.624) | 7.9 (7.6-9.3) | 16000 (15999-16001) | 271 (269-273) | 1.2 (1.11-1.35) |
| B-5000 | 3 | 5000 (5000-5000)/5000 | 100 (100-100) | 0.277 (0.277-0.351) | 0.502 (0.482-0.636) | 0.945 (0.909-1.521) | 19.4 (18.4-21.8) | 40000 (39998-40003) | 676 (666-685) | 3.04 (2.64-3.36) |
| C-writers | 3 | 40 (40-40)/40 | 100 (100-100) | 0.703 (0.636-0.731) | 1.521 (1.176-1.551) | 2.215 (1.891-2.26) | 5.3 (4.7-7.9) | 3900 (3899-3900) | 21 (21-21) | 0.27 (0.21-0.28) |
| D-db-1000 | 3 | 1000 (1000-1000)/1000 | 100 (100-100) | 0.277 (0.277-0.3) | 0.42 (0.412-0.543) | 0.588 (0.565-1.065) | 6.3 (5.4-14.5) | 8000 (7999-8000) | 158 (158-162) | 1.6 (1.54-1.63) |
| E-control | 3 | 50 (50-50)/50 | 100 (100-100) | 0.717 (0.689-0.776) | 1.491 (1.405-1.713) | 2.088 (1.854-2.398) | 4.2 (3.1-23.1) | 9801 (9800-9801) | 46 (46-46) | 0.55 (0.5-0.63) |
| E-stall | 3 | 50 (50-50)/50 | 100 (100-100) | 0.662 (0.662-0.776) | 1.35 (1.324-1.646) | 1.782 (1.747-2.305) | 3.4 (2.9-3.6) | 8800 (8799-8801) | 46 (46-46) | 0.51 (0.45-0.61) |
| F-storm | 3 | 500 (500-500)/500 | 99.98 (99.97-99.98) | 0.543 (0.482-0.624) | 0.964 (0.891-1.223) | 1.35 (1.324-1.817) | 25.4 (15.6-25.7) | 4798 (4797-4799) | 66 (65-66) | 0.41 (0.33-0.53) |
| B-10000 | 1 | 10000/10000 | 100 | 0.636 | 35.44 | 78.252 | 261.3 | 80004 | 1304 | 5.11 |
| S-hot | 1 | 500/500 | 100 | 0.588 | 2.755 | 7.127 | 84 | 119999 | 202 | 5.86 |

Per-scenario extras (first run shown; see the JSON for all):

- **A-100**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **A-400**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **B-500**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **B-1000**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **B-2000**: generator write errors 1, skipped ticks 0; relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **B-5000**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **C-writers**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **D-db-1000**: relay counters: kicks +0, rejected +0, persisted +50003, persist_errors +0, pending after 0
- **E-control**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **E-stall**: stalled peers ended: {"eof":5}; relay counters: kicks +5, rejected +0, persisted +0, persist_errors +0, pending after 0
- **F-storm**: storm: killed 250, rejoined 250, failed 0, rejoin p50 4.702 ms p95 22.474 ms max 36.592 ms; replay 32518 frames / 3271 KiB not counted; relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **B-10000**: unexpected disconnects: {"other: failed to get reader: use of closed network connection":1}; relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
- **S-hot**: relay counters: kicks +0, rejected +0, persisted +0, persist_errors +0, pending after 0
