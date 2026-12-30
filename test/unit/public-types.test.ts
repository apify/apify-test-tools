import { describe, expectTypeOf, it } from 'vitest';

import type {
    ActorTestOptions,
    ClosedInterval,
    CrawlerStatistics,
    Dataset,
    Interval,
    OpenInterval,
    RunOptions,
    RunStatus,
    RunTaskOptions,
    RunTestResult,
    ToFinishWithOptions,
} from '../../index.js';

// Deep imports fail since the package has an `exports` map, so the types in the public API come from its root.
// `npm run type-check` checks this file: a type that stops being exported fails it.
describe('public types', () => {
    it('exports Interval and its variants', () => {
        expectTypeOf<number>().toExtend<Interval>();
        expectTypeOf<{ min: number }>().toExtend<OpenInterval>();
        expectTypeOf<{ max: number }>().toExtend<OpenInterval>();
        expectTypeOf<ClosedInterval>().toExtend<Interval>();
        expectTypeOf<string>().not.toExtend<Interval>();
    });

    it('exports the toFinishWith options', () => {
        expectTypeOf<ToFinishWithOptions<'actor-start'>['datasetItemCount']>().toEqualTypeOf<Interval>();
        expectTypeOf<{ datasetItemCount: 1; chargedEventCounts: { 'actor-start': { min: 1 } } }>().toExtend<
            ToFinishWithOptions<'actor-start'>
        >();
        expectTypeOf<'SUCCEEDED'>().toExtend<RunStatus>();
    });

    it('allows partial Task input only at the top level and reserves build selection', () => {
        type Input = { query: string; filters: { min: number; max: number } };
        expectTypeOf<RunTaskOptions<Input>['input']>().toEqualTypeOf<Partial<Input> | undefined>();
        expectTypeOf<NonNullable<RunTaskOptions['options']>>().not.toHaveProperty('build');
    });

    it('exports the types of the run options and results', () => {
        expectTypeOf<RunOptions<{ query: string }>['input']>().toEqualTypeOf<{ query: string } | undefined>();
        expectTypeOf<ActorTestOptions['retry']>().not.toBeNever();
        expectTypeOf<Awaited<ReturnType<RunTestResult['getStatistics']>>>().toEqualTypeOf<
            CrawlerStatistics | undefined
        >();
        expectTypeOf<Awaited<ReturnType<RunTestResult['getDataset']>>>().toEqualTypeOf<Dataset<unknown>>();
    });
});
