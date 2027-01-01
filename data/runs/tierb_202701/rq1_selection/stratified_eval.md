# Stratified change-characteristic evaluation

generated: 2027-01-01T09:11:34.015Z

## controlled

| stratum | n | avg full | file reduction | graph reduction | gain (graph-file) | Safety_cov | fallback |
|---|---:|---:|---:|---:|---:|---:|---:|
| leaf_single_function | 24 | 6 | 0.625 | 0.8889 | 0.2639 | 0.5833 | 0 |

| T_file/T_fn group | n | avg T_file | avg T_fn | file reduction | graph reduction | gain | Safety_cov |
|---|---:|---:|---:|---:|---:|---:|---:|
| spread_positive | 14 | 3.0714 | 0.0714 | 0.4881 | 0.9405 | 0.4524 | 0.2857 |
| overlap_equal | 10 | 1.1 | 1.1 | 0.8166 | 0.8166 | 0 | 1 |

| controlled type | n | avg full | file reduction | graph reduction | gain |
|---|---:|---:|---:|---:|---:|
| ui_text | 5 | 6 | 0.8333 | 0.8333 | 0 |
| logic | 5 | 6 | 0.8 | 0.9 | 0.1 |
| new_feature_gap | 3 | 6 | 0 | 1 | 1 |
| multi_file | 3 | 6 | 0.6667 | 0.7778 | 0.1111 |
| locator_break | 2 | 6 | 0.8333 | 0.8333 | 0 |
| refactor_noise | 2 | 6 | 0.75 | 1 | 0.25 |
| route | 2 | 6 | 0 | 1 | 1 |
| assertion_break | 2 | 6 | 0.8333 | 0.8333 | 0 |

## actual_desktop

| stratum | n | avg full | file reduction | graph reduction | gain (graph-file) | Safety_cov | fallback |
|---|---:|---:|---:|---:|---:|---:|---:|
| leaf_single_function | 2 | 34 | 0.5 | 1 | 0.5 | 0.5 | 1 |
| small_multi_function | 1 | 34 | 0 | 0.2941 | 0.2941 | 0.7059 | 0 |
| multi_function_shared | 16 | 34 | 0.0349 | 0.5919 | 0.557 | 0.443 | 5 |

| T_file/T_fn group | n | avg T_file | avg T_fn | file reduction | graph reduction | gain | Safety_cov |
|---|---:|---:|---:|---:|---:|---:|---:|
| spread_positive | 14 | 32.6429 | 4.7857 | 0.0399 | 0.7689 | 0.729 | 0.271 |
| overlap_equal | 5 | 27.2 | 27.2 | 0.2 | 0.2 | 0 | 1 |

## koenig_lexical

| stratum | n | avg full | file reduction | graph reduction | gain (graph-file) | Safety_cov | fallback |
|---|---:|---:|---:|---:|---:|---:|---:|
| leaf_single_function | 1 | 747 | 0.8661 | 0.9411 | 0.075 | 0.44 | 0 |
| small_multi_function | 2 | 745.5 | 0.8685 | 0.9088 | 0.0403 | 0.7088 | 1 |
| multi_function_shared | 7 | 745.8571 | 0.479 | 0.5319 | 0.0529 | 0.6331 | 1 |

| T_file/T_fn group | n | avg T_file | avg T_fn | file reduction | graph reduction | gain | Safety_cov |
|---|---:|---:|---:|---:|---:|---:|---:|
| spread_positive | 9 | 252.3333 | 123.3333 | 0.6618 | 0.7202 | 0.0584 | 0.5877 |
| overlap_equal | 1 | 746 | 746 | 0 | 0 | 0 | 1 |

## mermaid_live

| stratum | n | avg full | file reduction | graph reduction | gain (graph-file) | Safety_cov | fallback |
|---|---:|---:|---:|---:|---:|---:|---:|
| leaf_single_function | 1 | 23 | 0 | 0 | 0 | 1 | 0 |
| small_multi_function | 1 | 23 | 0 | 0 | 0 | 1 | 0 |
| multi_function_shared | 3 | 23 | 0 | 0 | 0 | 1 | 0 |

## tldraw_examples

| stratum | n | avg full | file reduction | graph reduction | gain (graph-file) | Safety_cov | fallback |
|---|---:|---:|---:|---:|---:|---:|---:|
| multi_function_shared | 12 | 11 | 0.25 | 0.5 | 0.25 | 0.75 | 0 |
