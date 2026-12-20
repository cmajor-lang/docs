import { WebAudioModule } from './sdk/index.js';
import { CompositeAudioNode, ParamMgrFactory } from './sdk/parammgr.js';
import * as patch from "./cmaj_Faust__Cmajor_integration_example.js";
import { createPatchViewHolder } from "./cmaj_api/cmaj-patch-view.js"

const getBaseUrl = (relativeURL) => {
  const baseURL = relativeURL.href.substring(0, relativeURL.href.lastIndexOf('/'));
  return baseURL;
};

class CmajNode extends CompositeAudioNode
{
  constructor (context, options)
  {
    super (context, options);
  }

  setup (patchConnection, paramManagerNode, isConnectedToWamProcessor)
  {
    this.patchConnection = patchConnection;

    const getInputWithPurpose = (purpose) =>
    {
      for (const i of this.patchConnection.inputEndpoints)
        if (i.purpose === purpose)
          return i.endpointID;
    }

    if (getInputWithPurpose ("audio in"))
      this.connect (this.patchConnection.audioNode, 0, 0);

    this._wamNode = paramManagerNode;
    this._output = this.patchConnection.audioNode;

    const midiEndpointID = getInputWithPurpose ("midi in");

    // (if the worklet can't take the MIDI from the ParamMgr's processor, it's forwarded from here)
    if (midiEndpointID && ! isConnectedToWamProcessor)
    {
      this._wamNode.addEventListener('wam-midi', ({ detail }) =>
      {
        this.patchConnection.sendMIDIInputEvent (midiEndpointID, detail.data.bytes[2] | (detail.data.bytes[1] << 8) | (detail.data.bytes[0] << 16));
      });
    }
  }

  // ParamMgrNode.scheduleEvents() applies wam-automation events to its parameters straight away,
  // and also sends them to its processor, which passes each one back when it's due, and then it
  // gets applied again: that inserts another copy into the parameter's automation at whatever
  // point it has got to, which changes the ramps, differently each time. So the automation is
  // applied here, and only the other events go to the processor.
  scheduleEvents (...events)
  {
    const otherEvents = [];

    for (const event of events)
    {
      if (event?.type === "wam-automation")
        this._wamNode.scheduleAutomation (event);
      else
        otherEvents.push (event);
    }

    if (otherEvents.length > 0)
      this._wamNode.scheduleEvents (...otherEvents);
  }

  getState()
  {
    return new Promise ((data) =>
    {
      this.patchConnection.requestFullStoredState (msg => { data (msg); });
    });
  }

  setState(...args)
  {
    this.patchConnection.sendFullStoredState (...args);
  }
}

export default class CmajModule extends WebAudioModule
{
  async createAudioNode (options)
  {
    const node = new CmajNode(this.audioContext);

    this.patchConnection = await patch.createAudioWorkletNodePatchConnection (this.audioContext, "Faust__Cmajor_integration_example");

    const paramMgrNode = await ParamMgrFactory.create(this, this.buildParameterConfig());

    // The worklet takes the MIDI and parameter values straight from the ParamMgr's processor on
    // the audio thread if it can, because forwarding them from the main thread adds latency, and
    // doesn't work at all when an OfflineAudioContext is rendering, as the main thread doesn't get
    // a turn until the render has finished.
    const midiInputEndpointID = this.patchConnection.inputEndpoints.find (({ purpose }) => purpose === "midi in")?.endpointID;

    this.isConnectedToWamProcessor = await this.patchConnection.connectToWamProcessor ({ moduleId: this.moduleId,
                                                                                        instanceId: this.instanceId,
                                                                                        midiInputEndpointID });

    node.setup (this.patchConnection, paramMgrNode, this.isConnectedToWamProcessor);

    return node;
  }

  async initialize (state)
  {
    const hasPurpose = (endpoints, purpose) =>
    {
      for (const i of endpoints)
        if (i.purpose === purpose)
          return true;

      return false;
    }

    const descriptor =
    {
      identifier:     patch.manifest.ID,
      name:           patch.manifest.name,
      description:    patch.manifest.description,
      version:        patch.manifest.version,
      vendor:         patch.manifest.manufacturer,
      isInstrument:   patch.manifest.isInstrument,
      thumbnail:      patch.manifest.icon,
      website:        patch.manifest.URL,
      hasMidiInput:   hasPurpose (patch.getInputEndpoints(), "midi in"),
      hasAudioInput:  hasPurpose (patch.getInputEndpoints(), "audio in"),
      hasMidiOutput:  hasPurpose (patch.getOutputEndpoints(), "midi out"),
      hasAudioOutput: hasPurpose (patch.getOutputEndpoints(), "audio out"),
    };

    Object.assign (this.descriptor, descriptor);
    return super.initialize(state);
  }

  buildParameterConfig()
  {
    const paramsConfig = {}, internalParamsConfig = {};

    const inputParameters  = this.patchConnection.inputEndpoints.filter (({ purpose }) => purpose === "parameter");

    inputParameters.forEach ((endpoint) =>
    {
      const minValue = endpoint.annotation.min ?? 0;
      const maxValue = endpoint.annotation.max ?? 1;
      const defaultValue = endpoint.annotation.init ?? minValue;

      // The ParamMgr gives an onChange callback the value minus max (0, minValue), which
      // is the offset it needs for an AudioParam's intrinsic value, so add it back here.
      // While the context is suspended, the ParamMgr passes on the internal defaultValue
      // without subtracting anything, so that's given with the offset already removed.
      const offset = Math.max (0, minValue);

      // N.B. the worklet relies on the WAM's parameters having the same IDs and values as the
      // patch's when it takes their values from the ParamMgr's processor
      paramsConfig[endpoint.endpointID] = { defaultValue, minValue, maxValue };

      internalParamsConfig[endpoint.endpointID] =
      {
        defaultValue: defaultValue - offset,
        minValue,
        maxValue,
        // (the ParamMgr polls for changes on the main thread to call this, which is only needed
        // if the worklet couldn't connect to its processor to take the values from there)
        onChange: (value) =>
        {
          if (! this.isConnectedToWamProcessor)
            this.patchConnection.sendEventOrValue (endpoint.endpointID, value + offset);
        }
      };
    });

    return { paramsConfig, internalParamsConfig };
  }

  createGui()
  {
    return createPatchViewHolder (this.patchConnection);
  }

  destroyGui()
  {
  }
}
