# Changelog

## 1.1.5 (2026-12-23)

- **Megapixels in the estimate.** On a model priced by megapixels, such as `black-forest-labs/flux-2-flex`, the estimate was always the price of one megapixel, so `max-cost` could let a run above your limit start. It now counts the output's `width` and `height` and the size of every input image. An edit of one 1920 x 1080 photo is estimated at $0.18 instead of $0.06.
- When a run has no width and height, as on `wiro/img-to-img-flux`, or both are 0, the output counts at the size of its largest input image: $0.02 for an 800 x 600 photo and $0.24 for a 4000 x 3000 one.
- The size of an image given as an `https` URL is not known before the run. The estimate counts it as one megapixel, the log says how much the run can cost at most, and `max-cost` is checked against that amount. An input image at an `http` address is always billed as one megapixel.
- When the output takes the size of an image given as a URL, the price is not known before the run. The log says so, and a run with `max-cost` does not start. Put the image in `files`, or set a width and a height on a model that has them.
- In workflow mode, a file with a comma in its name counted as two files in the estimate. It counts as one now.
- **The cost of a workflow run is what you were charged.** `cost`, the log and the job summary could show the list price of a step with a discount: $0.15 instead of $0.06 with `wiro/minimax-h3-turbo`. The action now waits up to a few seconds for the charge. In model mode it also does so when it could not read the model's details. If the charge does not come in time, `cost` is the list price and the log says so.

## 1.1.4 (2026-12-23)

- **Estimates count every output file.** `wiro/smart-resize` makes one file for each size in `targetSizes`: its three starting sizes were estimated at $0.059, the price of one file, instead of $0.177. A model without a prompt, such as a background remover or a converter, makes one file for each input file: five images on `wiro/remove-background` were estimated at $0.01 instead of $0.05. So `max-cost` could let a run above your limit start.
- `maxImages`, the most images a model such as `bytedance/seedream-v4-5` may make, counts in the estimate: the model can make that many, and each one is billed.
- A run of a model with a 100% discount is estimated at $0, so `max-cost` no longer refuses one whose price is set when it ends.
- `cost` is what you were charged. In model mode it was the list price, also for a model with a discount.

## 1.1.3 (2026-12-22)

- **Input images in the estimate.** On some models, each input image adds an amount to the price of every output file. The estimate now counts it, also for the files in `files`, before they are uploaded. An image at $0.006 that adds $0.01 for each input image is estimated at $0.078 for two input images and `samples: 3`. A mask or a markup is not counted.
- For a model that takes the number of images in `n`, the estimate counts all of them. `alibaba/qwen-image-3-0` with `n: 3` was estimated at $0.04, the price of one image, instead of $0.12.

## 1.1.2 (2026-12-21)

- **Estimates by file count.** For a model priced by how many files a run gets, the estimate now uses the price Wiro AI bills. With two or more images, `qwen/qwen-image-2-1` was estimated at its price without an image: $0.03 instead of $0.05 at the default size, and $0.04 instead of $0.13 at another aspect ratio. So `max-cost` could let a run above your limit start.
- Several file URLs in one text, separated by commas, count as several files in the estimate, and blank entries in a list don't count.

## 1.1.1 (2026-11-28)

- The price estimate reads Wiro's renamed price methods (`per-run`, `per-output-file`, `per-input-character` and the rest), so the estimate before a run and the `max-cost` check work with the current catalog. A row with a method Wiro does not bill by has no price before the run, so `max-cost` does not start it.
- The new `per-input-video-second` is a price per second of input video in the estimate log, and an option's `maxSeconds` is named with it: "$0.025 per second of input video, each input at most 60 seconds".
- The units use Wiro's words: "per prompt character", "per second of output video", "per input and output token".

## 1.1.0 (2026-11-11)

- **Workflow mode.** Run one of your Wiro AI workflows by its link or full slug. `params` sets its inputs and `files` uploads local files for them. The action checks the inputs before it starts, logs each step, returns the End node's results in `outputs`, `urls` and `text`, and downloads files. The new `run-token` output holds the run's token.
- **Cost limit.** The action estimates the price before every run, logs it and sets the new `estimated-cost` output. A run whose estimate is above `max-cost`, or whose price can't be confirmed under it, does not start.
- **Required parameters.** In model mode, a required parameter you leave out, such as an output format, gets the default the model's form on wiro.ai starts with. The log lists them.
- New README examples: a release banner with a short video, the release notes read aloud, a README translation in a pull request, a social share card and a workflow run.
- `mode` can be left out when `workflow` is set, and `model` is no longer marked required, since workflow mode doesn't use it.

## 1.0.0 (2026-11-11)

- First release: model mode and llm mode, local files as inputs, downloads, signature authentication, the job summary, and stopping the task on timeout or cancellation.
