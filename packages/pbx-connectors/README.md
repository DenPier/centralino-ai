# PBX connectors

`GenericSipConnector` and `ThreeCxSipConnector` are policy adapters around an
injected `SipCallControl`. They validate tenant ownership, destination type,
dial characters, SIP domains and caller-ID policy before handing a structured
request to the FreeSWITCH control-plane integration. They are not SIP stacks.
The advertised transfer capability is implemented by an ESL-authorized
`pbx-outbound` XML context: the controller supplies bounded channel variables,
the private context consumes its marker before bridging, and no generic dial
route is exposed from the public SIP context.

3CX uses the same standard-SIP implementation. `technicalPrefix: "880"` with
`technicalPrefixMode: "prepend"` maps extension `203` to technical DID `880203`.
Using mode `strip` maps an already namespaced `880203` back to `203` and requires
the prefix to be present.

The exported Asterisk, FreePBX, public-DID and proprietary-API classes are
explicit placeholders. Every method throws `ConnectorNotImplementedError`;
they never return fake call legs, health results or feature claims. Asterisk or
FreePBX deployments that only need a standard SIP trunk should select the
working generic SIP connector until a vendor control adapter is implemented.
