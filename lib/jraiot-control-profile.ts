// Application mapping is distinct from hardware channel names.
// New projects can supply their own profile; backend controls are still
// explicitly allowlisted and may not be enabled merely by changing labels.
export const controlProfile={
  hardware:"EG118",
  application:"ADI Smart Incinerator",
  do1:{alias:"Winsen supply",contact:"COM–NC",loadOnWhenCoilEnergized:false,nominalVoltage:24},
  do2:{alias:"Spare relay"},
  serial:{baud:9600,format:"8N1",protocol:"Modbus RTU"},
  nodes:[
    {id:"03",name:"CWT TH01S",key:"cwt",detail:"Air / RH"},
    {id:"02",name:"Ebyte ME31",key:"ebyte",detail:"CH4 / CH5"},
    {id:"01",name:"Winsen ZEH100",key:"zeh100",detail:"Gas sensor"}
  ]
} as const;
