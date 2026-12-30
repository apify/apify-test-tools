# Changelog

All notable changes to this project will be documented in this file.

<!-- git-cliff-unreleased-start -->
## 1.0.2 - **not yet released**

### 🚀 Features

- Ad-hoc Actors built from repository files in `testActor` ([#31](https://github.com/apify/apify-test-tools/pull/31)) ([7ecb237](https://github.com/apify/apify-test-tools/commit/7ecb23790920964655dfede3f58358c18a703a51)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#38](https://github.com/apify/apify-test-tools/issues/38)
- Tag workflow only accepts commits off of master, removed redundant workflow ([#56](https://github.com/apify/apify-test-tools/pull/56)) ([7f8b5c9](https://github.com/apify/apify-test-tools/commit/7f8b5c93627c34f426e31e8791a25303302e8ed7)) by [@JuanGalilea](https://github.com/JuanGalilea)
- **workflows:** Build before installing dependencies, catch env hijacking, read-only tokens ([#50](https://github.com/apify/apify-test-tools/pull/50)) ([139706f](https://github.com/apify/apify-test-tools/commit/139706fbf7b657f77bc995686bf8cba28d4b3686)) by [@metalwarrior665](https://github.com/metalwarrior665)
- RunTask within testActor ([#66](https://github.com/apify/apify-test-tools/pull/66)) ([9e4ccae](https://github.com/apify/apify-test-tools/commit/9e4ccaed7dfceaa75cc8c3ea5c63943c538effcc)) by [@JuanGalilea](https://github.com/JuanGalilea)
- Expose built actors and ids on test ([#65](https://github.com/apify/apify-test-tools/pull/65)) ([846fc01](https://github.com/apify/apify-test-tools/commit/846fc01edee61a72ee44c301ae2dd8a33edb9935)) by [@JuanGalilea](https://github.com/JuanGalilea)

### 🐛 Bug Fixes

- **lib:** Export the public API&#x27;s types from the package root ([#55](https://github.com/apify/apify-test-tools/pull/55)) ([ba49554](https://github.com/apify/apify-test-tools/commit/ba49554cd7f4a55d701feacde062a4c4e32acced)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **lib:** Keep the run&#x27;s status message when sharing it ([#70](https://github.com/apify/apify-test-tools/pull/70)) ([cf04366](https://github.com/apify/apify-test-tools/commit/cf0436647c700f7e36a24f4f8a92fde78a0be160)) by [@metalwarrior665](https://github.com/metalwarrior665)


<!-- git-cliff-unreleased-end -->
## [1.0.1](https://github.com/apify/apify-test-tools/releases/tag/v1.0.1) (2026-12-11)

### 🚀 Features

- **pagerDuty:** Incident raising&#x2F;resolution off of e2e (#275) ([4973570](https://github.com/apify/apify-test-tools/commit/497357009e2d065237f2c4561e0723ea994003ff)) by [@JuanGalilea](https://github.com/JuanGalilea)
- **lib:** Share test runs with anyone who has their link (#278) ([fe9efc3](https://github.com/apify/apify-test-tools/commit/fe9efc3db7a8c13846889d0d1065e440cdbcf5cb)) by [@metalwarrior665](https://github.com/metalwarrior665)

### 🐛 Bug Fixes

- **workflows:** Load the review prompt through a $&#x2F; action ([e4acf09](https://github.com/apify/apify-test-tools/commit/e4acf094cd549f31368f2ad8606084927efe920c)) by [@artogahr](https://github.com/artogahr)
- Wait for `chargedEventCounts` in `toFinishWith` ([#34](https://github.com/apify/apify-test-tools/pull/34)) ([39df6d5](https://github.com/apify/apify-test-tools/commit/39df6d539f25c54e5d73354c522e39627dbfdbcf)) by [@metalwarrior665](https://github.com/metalwarrior665)

### Debug

- Add comment for manual stable release workflow ([#46](https://github.com/apify/apify-test-tools/pull/46)) ([ae287be](https://github.com/apify/apify-test-tools/commit/ae287be028dff78a7f89c3ca81fce8ad77bf3875)) by [@metalwarrior665](https://github.com/metalwarrior665)


## [1.0.0](https://github.com/apify/apify-test-tools/releases/tag/v1.0.0) (2026-12-07)

### 🚀 Features

- **cli-test:** Fail when no test ran although Actors were given ([#248](https://github.com/apify/apify-test-tools/pull/248)) ([7f5ac67](https://github.com/apify/apify-test-tools/commit/7f5ac67fe7dab6e12fdbd1d21542c78d26d9cd2a)) by [@metalwarrior665](https://github.com/metalwarrior665)
- Add per-Actor test tokens support - enables server mode testing ([#240](https://github.com/apify/apify-test-tools/pull/240)) ([1081f01](https://github.com/apify/apify-test-tools/commit/1081f01aa471d716e647f1955b3755909d4ee13d)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **workflows:** Skip rebuilds for test-only changes on PRs ([#241](https://github.com/apify/apify-test-tools/pull/241)) ([c78355d](https://github.com/apify/apify-test-tools/commit/c78355d84d0d48feedc0189bba2c06644db5fad4)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#1](https://github.com/apify/apify-test-tools/issues/1), [#176](https://github.com/apify/apify-test-tools/issues/176)
- **workflows:** Record who humanizes new investigate-and-fix issues ([#253](https://github.com/apify/apify-test-tools/pull/253)) ([7df9c6f](https://github.com/apify/apify-test-tools/commit/7df9c6f3b6adbed5ffc8acbc40e0245373433c58)) by [@poshengchiang](https://github.com/poshengchiang)
- Target standby builds directly with X-Actor-Build ([#233](https://github.com/apify/apify-test-tools/pull/233)) ([5fb376f](https://github.com/apify/apify-test-tools/commit/5fb376fe60dadbe5bbb3e9505e60badb8bfc9b71)) by [@JuanGalilea](https://github.com/JuanGalilea)
- **lib:** Rename standby to server interface ([#263](https://github.com/apify/apify-test-tools/pull/263)) ([dcfce8e](https://github.com/apify/apify-test-tools/commit/dcfce8e8d246929ab1af0dcd925ce57152169928)) by [@metalwarrior665](https://github.com/metalwarrior665)
- [**breaking**] V1 transition ([#252](https://github.com/apify/apify-test-tools/pull/252)) ([2524ebf](https://github.com/apify/apify-test-tools/commit/2524ebfad2ae22db78d048cfa0e11a9d3e08f5e4)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#35](https://github.com/apify/apify-test-tools/issues/35), [#44](https://github.com/apify/apify-test-tools/issues/44), [#111](https://github.com/apify/apify-test-tools/issues/111), [#149](https://github.com/apify/apify-test-tools/issues/149)

### 🐛 Bug Fixes

- **test/cli-compile:** Handle SIGTERM SIGINT etc without leaving trash behind ([#250](https://github.com/apify/apify-test-tools/pull/250)) ([41d9237](https://github.com/apify/apify-test-tools/commit/41d923769a1747979b6ad3df7765361b69ee9fbc)) by [@JuanGalilea](https://github.com/JuanGalilea)
- Use actor.json links for change detection and changelogs ([#232](https://github.com/apify/apify-test-tools/pull/232)) ([4498c94](https://github.com/apify/apify-test-tools/commit/4498c9440ce6ab8d80c53b1450f2afb1b746462e)) by [@JuanGalilea](https://github.com/JuanGalilea), closes [#229](https://github.com/apify/apify-test-tools/issues/229)
- **get-affected-actors:** Accept refs such as HEAD~1 in --since ([#258](https://github.com/apify/apify-test-tools/pull/258)) ([d251d14](https://github.com/apify/apify-test-tools/commit/d251d148532fe6eca469ebcec258c5c6302bbae7)) by [@harshmaur](https://github.com/harshmaur), closes [#256](https://github.com/apify/apify-test-tools/issues/256)
- **get-affected-actors:** Match file entries in overrideActorContext ([#259](https://github.com/apify/apify-test-tools/pull/259)) ([416c022](https://github.com/apify/apify-test-tools/commit/416c022d4082c4a7cf89ca50787fa58e4af90843)) by [@harshmaur](https://github.com/harshmaur), closes [#257](https://github.com/apify/apify-test-tools/issues/257)


## [0.11.0](https://github.com/apify/apify-test-tools/releases/tag/v0.11.0) (2026-11-10)

### 🚀 Features

- **ci:** Ship the workflows&#x27; CLI as a bundle in the action instead of installing it ([#200](https://github.com/apify/apify-test-tools/pull/200)) ([a0ef975](https://github.com/apify/apify-test-tools/commit/a0ef9756123a30a8210590b080a2a289c6a9c17c)) by [@metalwarrior665](https://github.com/metalwarrior665)
- [**breaking**] Revamp get-affected-actors to be a core logic command ([#190](https://github.com/apify/apify-test-tools/pull/190)) ([ea5f244](https://github.com/apify/apify-test-tools/commit/ea5f244cfd42bf3fa9ffd38cd2ad499dde2e83f8)) by [@metalwarrior665](https://github.com/metalwarrior665)
- [**breaking**] Add logic-less build command and use command chaining in workflows ([#193](https://github.com/apify/apify-test-tools/pull/193)) ([e5b0b86](https://github.com/apify/apify-test-tools/commit/e5b0b86ee06fca51d4be0ddc81b0a4a469d31603)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **get-affected-actors:** Three-dot diff, narrowed per Actor with --since ([#204](https://github.com/apify/apify-test-tools/pull/204)) ([fa9a0e7](https://github.com/apify/apify-test-tools/commit/fa9a0e7518764dd4722ec9ecbf67b2a26a5a062e)) by [@metalwarrior665](https://github.com/metalwarrior665)
- Add effort input to Claude investigate-and-fix workflow ([#221](https://github.com/apify/apify-test-tools/pull/221)) ([c2ac078](https://github.com/apify/apify-test-tools/commit/c2ac078aec9ef02337af0e5c06db1b947b6c969b)) by [@foxt451](https://github.com/foxt451)
- **ci:** Support pnpm ([#214](https://github.com/apify/apify-test-tools/pull/214)) ([ee7d734](https://github.com/apify/apify-test-tools/commit/ee7d7340564c5b8657a8a1f0cf920d67b40ae013)) by [@ruocco-l](https://github.com/ruocco-l)
- Support flexible secret passing methods in workflows ([#225](https://github.com/apify/apify-test-tools/pull/225)) ([22f7e80](https://github.com/apify/apify-test-tools/commit/22f7e807ca3949656c15b79f848a192d71b15946)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#205](https://github.com/apify/apify-test-tools/issues/205)
- [**breaking**] Require env vars of test versions in sync with the default version ([#217](https://github.com/apify/apify-test-tools/pull/217)) ([a2481dd](https://github.com/apify/apify-test-tools/commit/a2481ddf09004308cb54e49b783c8b21a25dcbe4)) by [@metalwarrior665](https://github.com/metalwarrior665)
- Add impact &amp; priority assessment to claude investigator ([#216](https://github.com/apify/apify-test-tools/pull/216)) ([fd16622](https://github.com/apify/apify-test-tools/commit/fd16622b910ec6e9b5515ea0bd26b0a41c22bd23)) by [@foxt451](https://github.com/foxt451), closes [#208](https://github.com/apify/apify-test-tools/issues/208)
- Stale issue&#x2F;pr workflow ([#236](https://github.com/apify/apify-test-tools/pull/236)) ([aff1fa7](https://github.com/apify/apify-test-tools/commit/aff1fa778adb846a60fdacdd26aa13a71729613d)) by [@JuanGalilea](https://github.com/JuanGalilea), closes [#35](https://github.com/apify/apify-test-tools/issues/35)
- **workflows:** [**breaking**] Skip Slack when report-slack-channel is empty ([#238](https://github.com/apify/apify-test-tools/pull/238)) ([9a15b56](https://github.com/apify/apify-test-tools/commit/9a15b56de9ca42fb5ea753dc478116f9cd9c2c94)) by [@metalwarrior665](https://github.com/metalwarrior665)
- [**breaking**] Repo-root test-files-glob, platformTestsGlob in the config, and drop subtest ([#239](https://github.com/apify/apify-test-tools/pull/239)) ([640bc97](https://github.com/apify/apify-test-tools/commit/640bc97d9f16cfa07501bc4eae400cd2b1bd0c9c)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#192](https://github.com/apify/apify-test-tools/issues/192)

### 🐛 Bug Fixes

- **toBeObject:** Reject null ([#191](https://github.com/apify/apify-test-tools/pull/191)) ([6bdae49](https://github.com/apify/apify-test-tools/commit/6bdae4905756e0ae8dd6146942e6fc04dbead48e)) by [@JuanGalilea](https://github.com/JuanGalilea), closes [#88](https://github.com/apify/apify-test-tools/issues/88)
- Build and test on test-only changes even when .dockerignore lists the tests ([#177](https://github.com/apify/apify-test-tools/pull/177)) ([5cb1b5a](https://github.com/apify/apify-test-tools/commit/5cb1b5ab5f6f43ec279f9624b402e73d55a5974a)) by [@artogahr](https://github.com/artogahr), closes [#145](https://github.com/apify/apify-test-tools/issues/145)
- **git:** List both paths of moved files when detecting changes ([#215](https://github.com/apify/apify-test-tools/pull/215)) ([44ba565](https://github.com/apify/apify-test-tools/commit/44ba565242c1ac3daea281a648acb28712bb4363)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **workflows:** Load setup action and review prompt from the called commit ([#226](https://github.com/apify/apify-test-tools/pull/226)) ([7524711](https://github.com/apify/apify-test-tools/commit/752471135d4d147f6f6492a26c08af388d7ccf72)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **test:** Clean up compiled CLI dir when build fails ([#224](https://github.com/apify/apify-test-tools/pull/224)) ([f9f2f5c](https://github.com/apify/apify-test-tools/commit/f9f2f5c64cfe936ee0b72a0fbe7408282c68fbac)) by [@JuanGalilea](https://github.com/JuanGalilea)
- **cli-test:** Look up actor raw IDs for tests that reference them ([#234](https://github.com/apify/apify-test-tools/pull/234)) ([315baf4](https://github.com/apify/apify-test-tools/commit/315baf495dae984cbcd7056a101935536d7b0011)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **cli-test:** Warn instead of failing on Actors the tester token can&#x27;t see ([#237](https://github.com/apify/apify-test-tools/pull/237)) ([1d339ab](https://github.com/apify/apify-test-tools/commit/1d339ab04d3190191cffa3766e86a7c74c309985)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **run-with-apify-token:** Support all config modes ([#219](https://github.com/apify/apify-test-tools/pull/219)) ([4b9e95b](https://github.com/apify/apify-test-tools/commit/4b9e95b8328144eb77805ddd7ae1176ee14b84dc)) by [@JuanGalilea](https://github.com/JuanGalilea)
- **cli-test:** Run the platform tests of repos on lib versions before 0.10.0 ([#246](https://github.com/apify/apify-test-tools/pull/246)) ([6ee7460](https://github.com/apify/apify-test-tools/commit/6ee7460bb2c1fe611a96ad4e4cac8dc5cb9a7931)) by [@metalwarrior665](https://github.com/metalwarrior665)

### 🚜 Refactor

- [**breaking**] Remove build-for-test and release composite commands ([#203](https://github.com/apify/apify-test-tools/pull/203)) ([85efc54](https://github.com/apify/apify-test-tools/commit/85efc54697e98208c827c4f450906e00eebcd9ca)) by [@metalwarrior665](https://github.com/metalwarrior665)
- [**breaking**] Remove legacy get-commits, get-latest-commit and get-changed-files ([#228](https://github.com/apify/apify-test-tools/pull/228)) ([d254a6d](https://github.com/apify/apify-test-tools/commit/d254a6dd14ac9cb027a26ec73ca20a6ee10460ec)) by [@metalwarrior665](https://github.com/metalwarrior665)


## [0.10.1](https://github.com/apify/apify-test-tools/releases/tag/v0.10.1) (2026-10-13)

### 🚀 Features

- **relative-path:** Path safety and manipulation lib ([#154](https://github.com/apify/apify-test-tools/pull/154)) ([c151a1c](https://github.com/apify/apify-test-tools/commit/c151a1c2755fef98b335d48a3461f5042b90def9)) by [@JuanGalilea](https://github.com/JuanGalilea)
- **logger:** Add logger and ban console statements ([#170](https://github.com/apify/apify-test-tools/pull/170)) ([b295d36](https://github.com/apify/apify-test-tools/commit/b295d363276c92fc6c30dd34d7a90acef5d380bf)) by [@JuanGalilea](https://github.com/JuanGalilea), closes [#156](https://github.com/apify/apify-test-tools/issues/156)
- Give claude investigator a skill to test flakiness ([#184](https://github.com/apify/apify-test-tools/pull/184)) ([b490298](https://github.com/apify/apify-test-tools/commit/b4902987dc2ae55882463ff8223e1e9f25b8b497)) by [@foxt451](https://github.com/foxt451), closes [#162](https://github.com/apify/apify-test-tools/issues/162)

### 🐛 Bug Fixes

- **internal-workflows:** Wait out npm&#x27;s async publish before holding the major tag ([#160](https://github.com/apify/apify-test-tools/pull/160)) ([78434f0](https://github.com/apify/apify-test-tools/commit/78434f03d288ecbd383d55d56a1610f06ded298f)) by [@metalwarrior665](https://github.com/metalwarrior665)
- Skip builds and tests when the net diff is empty ([#171](https://github.com/apify/apify-test-tools/pull/171)) ([874d70c](https://github.com/apify/apify-test-tools/commit/874d70ca5506f7ec742a1808c9bf6c670f08552c)) by [@artogahr](https://github.com/artogahr)
- **workflows:** Add npm install step to Claude fix workflow ([#161](https://github.com/apify/apify-test-tools/pull/161)) ([d8884e0](https://github.com/apify/apify-test-tools/commit/d8884e07f778de14c8d9d7f0ec9e0a1672c224ad)) by [@foxt451](https://github.com/foxt451), closes [#39](https://github.com/apify/apify-test-tools/issues/39)
- **worktree:** Support worktree usage in tests ([#188](https://github.com/apify/apify-test-tools/pull/188)) ([ffc7e7b](https://github.com/apify/apify-test-tools/commit/ffc7e7bf1466af00eed671137feff0cbda712003)) by [@JuanGalilea](https://github.com/JuanGalilea)


## [0.10.0](https://github.com/apify/apify-test-tools/releases/tag/v0.10.0) (2026-09-30)

### 🚀 Features

- **config/modes:** Lay groundwork for multiple configuration structures ([#142](https://github.com/apify/apify-test-tools/pull/142)) ([7e18638](https://github.com/apify/apify-test-tools/commit/7e18638a8d3523154dbe819312c2b16b54c548ff)) by [@JuanGalilea](https://github.com/JuanGalilea)
- **workflows:** Host the reusable GitHub workflows in this repo ([#120](https://github.com/apify/apify-test-tools/pull/120)) ([10f089d](https://github.com/apify/apify-test-tools/commit/10f089d85146ceb7cdae964cfa1fc2577df43a37)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **mode:** Add grouped config mode ([#143](https://github.com/apify/apify-test-tools/pull/143)) ([9d0b93e](https://github.com/apify/apify-test-tools/commit/9d0b93e194a2cd810a31bcef4ca9457fd9ebfb9b)) by [@JuanGalilea](https://github.com/JuanGalilea)

### 🐛 Bug Fixes

- Apply default actor timeout to runs ([#134](https://github.com/apify/apify-test-tools/pull/134)) ([82f5f7d](https://github.com/apify/apify-test-tools/commit/82f5f7d4de990db7ad8edf940c19ffd6b20bad13)) by [@Patai5](https://github.com/Patai5)
- Copy cli to zip to KV store local builds ([#151](https://github.com/apify/apify-test-tools/pull/151)) ([ecdda58](https://github.com/apify/apify-test-tools/commit/ecdda58b68a8c7173a023e3a92689bc4fa0ce53c)) by [@gytelio](https://github.com/gytelio), closes [#140](https://github.com/apify/apify-test-tools/issues/140)

### 🚜 Refactor

- **workflows:** [**breaking**] Rename the floating tag to workflows-v0 ([#146](https://github.com/apify/apify-test-tools/pull/146)) ([c48fb22](https://github.com/apify/apify-test-tools/commit/c48fb223c885c4e5de7e5f64d8c14f6d03fcc7de)) by [@metalwarrior665](https://github.com/metalwarrior665)
- **bin:** [**breaking**] Remove GitHub event dependency from release command ([#153](https://github.com/apify/apify-test-tools/pull/153)) ([e6953aa](https://github.com/apify/apify-test-tools/commit/e6953aa095d1a92638c6d72441e1b312d9f835c3)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#131](https://github.com/apify/apify-test-tools/issues/131)


## [0.9.0](https://github.com/apify/apify-test-tools/releases/tag/v0.9.0) (2026-08-11)

### 🚀 Features

- [**breaking**] Replace folder naming convention for actor discovery with explicit config file ([#96](https://github.com/apify/apify-test-tools/pull/96)) ([bcf1187](https://github.com/apify/apify-test-tools/commit/bcf1187d98f74183a09b3edd91f7361097cba3e9)) by [@ruocco-l](https://github.com/ruocco-l), closes [#84](https://github.com/apify/apify-test-tools/issues/84)
- **only-and-omit:** Pick or exclude actors ([#113](https://github.com/apify/apify-test-tools/pull/113)) ([99506f6](https://github.com/apify/apify-test-tools/commit/99506f668073680eda6fb9d28e22881936b70d96)) by [@JuanGalilea](https://github.com/JuanGalilea)

### 🐛 Bug Fixes

- Use slack mrkdwn in release notifications ([#107](https://github.com/apify/apify-test-tools/pull/107)) ([b5314e4](https://github.com/apify/apify-test-tools/commit/b5314e42dead43ebe7d501c448287fb6f026e9ed)) by [@JMatej](https://github.com/JMatej)
- Increase dataset sync timeout ([#109](https://github.com/apify/apify-test-tools/pull/109)) ([9e61cce](https://github.com/apify/apify-test-tools/commit/9e61cce3e2c96e6513c41b92e856c7ed85899d87)) by [@Patai5](https://github.com/Patai5), closes [#687](https://github.com/apify/apify-test-tools/issues/687)


## [0.8.6](https://github.com/apify/apify-test-tools/releases/tag/v0.8.6) (2026-07-16)

### 🐛 Bug Fixes

- Dockerignore ([#104](https://github.com/apify/apify-test-tools/pull/104)) ([c041024](https://github.com/apify/apify-test-tools/commit/c0410246b7a911fb79e9e5b997d49181c8f8435f)) by [@gytelio](https://github.com/gytelio)


## [0.8.5](https://github.com/apify/apify-test-tools/releases/tag/v0.8.5) (2026-07-10)


## [0.8.4](https://github.com/apify/apify-test-tools/releases/tag/v0.8.4) (2026-07-10)

### 🚀 Features

- Build from local source, pushed as zip ([#100](https://github.com/apify/apify-test-tools/pull/100)) ([6058a39](https://github.com/apify/apify-test-tools/commit/6058a395faf006ddb6ee155f850e3b8fa9e69c94)) by [@gytelio](https://github.com/gytelio), closes [#93](https://github.com/apify/apify-test-tools/issues/93), [#94](https://github.com/apify/apify-test-tools/issues/94)


## [0.8.3](https://github.com/apify/apify-test-tools/releases/tag/v0.8.3) (2026-07-01)

### 🐛 Bug Fixes

- Add error explaining to build manually ([#99](https://github.com/apify/apify-test-tools/pull/99)) ([20eb7f5](https://github.com/apify/apify-test-tools/commit/20eb7f5e0493ea77e8d93f94c350d425a43cd570)) by [@gytelio](https://github.com/gytelio), closes [#98](https://github.com/apify/apify-test-tools/issues/98)


## [0.8.2](https://github.com/apify/apify-test-tools/releases/tag/v0.8.2) (2026-06-25)

### Change

- Stop autobuilding Actors on circ_le account ([#97](https://github.com/apify/apify-test-tools/pull/97)) ([39ce2e2](https://github.com/apify/apify-test-tools/commit/39ce2e225f0d13f3888deb6422cad90f2106190c)) by [@metalwarrior665](https://github.com/metalwarrior665)


## [0.8.1](https://github.com/apify/apify-test-tools/releases/tag/v0.8.1) (2026-06-10)

### 🐛 Bug Fixes

- Use long commit SHA in release workflow [internal] ([#86](https://github.com/apify/apify-test-tools/pull/86)) ([123a8d0](https://github.com/apify/apify-test-tools/commit/123a8d008f730c1cf4a144e4a5367ad4075ee232)) by [@fnesveda](https://github.com/fnesveda)
- **cli:** GitHub action rerun ignores last validated commit and reruns all commits ([#92](https://github.com/apify/apify-test-tools/pull/92)) ([4200f76](https://github.com/apify/apify-test-tools/commit/4200f76d0502c8de96704b86e0384dd29ed3d1cb)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#91](https://github.com/apify/apify-test-tools/issues/91)


## [0.8.0](https://github.com/apify/apify-test-tools/releases/tag/v0.8.0) (2026-05-12)

### 🚀 Features

- Option to use docker cache on all builds ([#83](https://github.com/apify/apify-test-tools/pull/83)) ([33f518a](https://github.com/apify/apify-test-tools/commit/33f518a70e753649d4ad730d33cfc7b5ed8cc5af)) by [@metalwarrior665](https://github.com/metalwarrior665)


## [0.7.1](https://github.com/apify/apify-test-tools/releases/tag/v0.7.1) (2026-04-27)

### 🚀 Features

- Add default 1 hour test run timeout ([#79](https://github.com/apify/apify-test-tools/pull/79)) ([c438350](https://github.com/apify/apify-test-tools/commit/c4383509b49228e251594b4b0a5c48fde94e71f7)) by [@Patai5](https://github.com/Patai5)


## [0.7.0](https://github.com/apify/apify-test-tools/releases/tag/v0.7.0) (2026-04-10)

### 🚀 Features

- **testStandby:** Allow for custom paths and headers ([#77](https://github.com/apify/apify-test-tools/pull/77)) ([4e48329](https://github.com/apify/apify-test-tools/commit/4e4832973ebff4e97725e1abb0020887c874d347)) by [@JuanGalilea](https://github.com/JuanGalilea)

### 🐛 Bug Fixes

- Standby tests ([#76](https://github.com/apify/apify-test-tools/pull/76)) ([33cd89c](https://github.com/apify/apify-test-tools/commit/33cd89cf9e512f422704eeb8f6c46e4e2759a902)) by [@oklinov](https://github.com/oklinov)

### ⚡ Performance

- **bin:** Don&#x27;t test if we merge master into cosmetic only changes ([#78](https://github.com/apify/apify-test-tools/pull/78)) ([bc899eb](https://github.com/apify/apify-test-tools/commit/bc899eb550283862fbdc3c44a4fca6f682017c43)) by [@metalwarrior665](https://github.com/metalwarrior665)


## [0.6.3](https://github.com/apify/apify-test-tools/releases/tag/v0.6.3) (2026-04-06)

### 🐛 Bug Fixes

- **bin:** Case sensitivity in file path handling for git operations ([#75](https://github.com/apify/apify-test-tools/pull/75)) ([ae15cb6](https://github.com/apify/apify-test-tools/commit/ae15cb6a5e0b52d9332b7149b0b4f760cb41953a)) by [@metalwarrior665](https://github.com/metalwarrior665)


## [0.6.2](https://github.com/apify/apify-test-tools/releases/tag/v0.6.2) (2026-03-27)

### 🚀 Features

- Add delete-old-build that was present in previous testing system ([#71](https://github.com/apify/apify-test-tools/pull/71)) ([ad521a8](https://github.com/apify/apify-test-tools/commit/ad521a8242a81dd9f92285dc9a3bddaf98685db2)) by [@metalwarrior665](https://github.com/metalwarrior665)



## [0.6.1](https://github.com/apify/apify-test-tools/releases/tag/v0.6.1) (2026-03-26)

## [0.6.0](https://github.com/apify/apify-test-tools/releases/tag/v0.6.0) (2026-03-26)

### 🚀 Features

- Make slack notification explictly opt in ([#60](https://github.com/apify/apify-test-tools/pull/60)) ([32fda72](https://github.com/apify/apify-test-tools/commit/32fda72726896d90c7a1444977b87e4aa8e8d247)) by [@ruocco-l](https://github.com/ruocco-l), closes [#55](https://github.com/apify/apify-test-tools/issues/55)
- **bin:** Don&#x27;t test on nonfunctional changes in json files ([#56](https://github.com/apify/apify-test-tools/pull/56)) ([5f3c7c5](https://github.com/apify/apify-test-tools/commit/5f3c7c56c710a9120f894bdb6fd13855bf46f9f8)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#54](https://github.com/apify/apify-test-tools/issues/54)

### 🐛 Bug Fixes

- **bin:** In --base-commit, allow both sha string and Commit object ([#70](https://github.com/apify/apify-test-tools/pull/70)) ([cf01cd0](https://github.com/apify/apify-test-tools/commit/cf01cd0f3483502379415c48cfbf0f11665467ae)) by [@metalwarrior665](https://github.com/metalwarrior665), closes [#67](https://github.com/apify/apify-test-tools/issues/67)

### Debug

- Bump version to test beta release ([1322d31](https://github.com/apify/apify-test-tools/commit/1322d31873b6d43e16a68e97bdc358752f813f79)) by [@metalwarrior665](https://github.com/metalwarrior665)

# Changelog

## 0.5.5

fix: disable logs from actor.call

## 0.5.4

fix: make createStandbyTask work again (clean API object)

## 0.5.2

fix: file diffs between commits
feat: annotate runs with test names

## 0.5.1

fix: properly check on maxRetriesPerRequest
fix: change module resolution to nodenext and fix types

## 0.5.0

feat: feat: add maxRetriesPerRequest test

## 0.4.0

- feat: verbose message for toFinishWith failed assertions
- docs: update retry count default value to 1

## 0.3.0

### Lib

- feat: prettify logs and slack reports of tests and releases
- chore: update dependencies

## 0.2.4

### Lib

- fix: make sure standby task's name is unique

## 0.2.3

### Lib

- feat: add `runId` option to test tests
- fix: PPE pass won't override overall pass

## 0.2.2

### Cli

- enhancement: make build logs prettier

### Lib

- feat: add `runResult.getKeyValueStoreClient()` method

## 0.2.1

### Lib

- fix: fix: deconstruct input before returning it

## 0.2.0

### Lib

- feat: testing standby actors

### Cli

- fix: parsing commits
- feat: add `--workspace` cli option