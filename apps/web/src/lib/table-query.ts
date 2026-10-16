import {createParser,createStandardSchemaV1,parseAsString,useQueryStates} from 'nuqs';
const boundedPage=createParser({parse(value){if(!/^\d+$/.test(value))return null;const page=Number(value);return page>=1&&page<=40001?page:null;},serialize:String}).withDefault(1);
const searchText=createParser({parse(value){return value.length<=200?value:null;},serialize:String}).withDefault('');
export const tableQueryParsers={page:boundedPage,search:searchText};
export const validateTableSearch=createStandardSchemaV1(tableQueryParsers,{partialOutput:true});
export function useTableQuery(){
 const [state,setState]=useQueryStates(tableQueryParsers,{history:'push',clearOnDefault:true,scroll:false});
 return {...state,pageSize:25,offset:(state.page-1)*25,setSearch:(search:string)=>setState({search,page:1}),setPage:(page:number)=>setState({page})};
}
