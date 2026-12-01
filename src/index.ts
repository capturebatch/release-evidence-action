import { run } from "./run";

run().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.stdout.write("::error::Unexpected error while running the CaptureBatch action.\n");
    process.exitCode = 1;
  },
);
