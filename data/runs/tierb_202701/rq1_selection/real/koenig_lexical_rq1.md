# RQ1 real: koenig_lexical (n=10, 10 distinct targets)

| method | Reduction (mean / median) | Safety | Precision |
|---|---|---|---|
| coverage_only（文件级覆盖基线） | 0.5956 / 0.8423 | 0.9805 | 0.9932 |
| uidiff_only | 1 / 1 | 0 | 1 |
| dual（函数执行边/四层图选择） | 0.6482 / 0.8926 | 0.6289 | 0.9997 |
