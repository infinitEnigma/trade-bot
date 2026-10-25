/** @format */

import {
  admissionPolicyFromEnv,
  symbolNotionalPolicyFromEnv,
} from "../../../core/strategies/admission/admission-policy.config";
import { createAdmissionPriceReader } from "../../../core/strategies/admission/admission-price-reader";
import { GridAdmissionService } from "../../../core/strategies/admission/grid-admission.service";
import type { VenuePriceReaders } from "../../../core/strategies/admission/admission-price-reader";
import { kodiakAdmissionPriceReader } from "../kodiak/admission-price";
import { lighterAdmissionPriceReader } from "../lighter/admission-price";

export interface GridAdmissionFactoryOptions {
  env?: NodeJS.ProcessEnv;
  venueReaders?: VenuePriceReaders;
}

export function createGridAdmissionService(
  options: GridAdmissionFactoryOptions = {}
): GridAdmissionService {
  const env = options.env ?? process.env;
  const venueReaders = options.venueReaders ?? {
    kodiak: kodiakAdmissionPriceReader,
    lighter: lighterAdmissionPriceReader,
  };

  return new GridAdmissionService({
    priceReader: createAdmissionPriceReader(venueReaders),
    notionalPolicy: symbolNotionalPolicyFromEnv(env),
    policy: admissionPolicyFromEnv(env),
  });
}
